/** Enterprise sign-in for network requests to the DSH Host. */
import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { CONNECT_PATH } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createEnterpriseProvider, EnterpriseError } from './provider.ts'
import type { EnterpriseGatewayConfig } from './provider.ts'
import { enterpriseAsset } from './page.ts'
import { clearStoredEnterpriseSession, readStoredEnterpriseSession, writeStoredEnterpriseSession } from './session-store.ts'

const gatewayKeyRef = 'DSH_ENTERPRISE_GATEWAY_API_KEY'

interface HostSettingsService {
  mutate(ns: string, ops: readonly { op: 'set'; path: readonly string[]; value: unknown }[], expectedRevision?: number): Promise<void>
  update(ns: string, patch: object, expectedRevision?: number): Promise<void>
}

interface HostCredentialsService {
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

interface GatewaySummary {
  provider: string
  displayName: string
  protocol: 'openai-completions' | 'anthropic-messages'
  baseUrl: string
  defaultModel: string
  models: string[]
  department?: string
}

/** Stable plugin name. */
export const name = 'host-enterprise-login'
/** Connection verifies operator identity and browser origin before enterprise sign-in. */
export const inject = ['webServer', 'connection', 'connection.authentication']

const prefix = '/enterprise-auth/'
const maxBodyBytes = 32_768
type AuthenticatedLogin = Awaited<ReturnType<ReturnType<typeof createEnterpriseProvider>['authenticate']>>

/** Host-local authorization available only on a dedicated enterprise profile. */
export interface EnterpriseWeknora {
  authorize(agent: { ctx?: Context; session?: unknown }, signal: AbortSignal): Promise<{
    baseUrl: string
    accessToken: string
    expiresAt: number
    signal: AbortSignal
  }>
}

interface MarketTenant {
  readonly origin: string
  readonly enterpriseCode: string
  readonly appCode: string
}

interface MarketSession extends MarketTenant {
  readonly expiresAt: number
  readonly dedicatedProfile: boolean
}

/** Resolve the verified tenant and exchange its session for a catalog-specific grant. */
export interface EnterpriseMarketIdentity {
  readonly dedicatedProfile: boolean
  readonly dedicatedIdentity?: MarketTenant
  /** @param req - the HTTP request admitted by this Host. @returns Its active enterprise identity. */
  forRequest(req: IncomingMessage): MarketSession | undefined
  /**
   * @param req - the HTTP request admitted by this Host.
   * @param catalogUrl - the catalog address pinned by the deployment.
   * @param signal - aborts the exchange or the subsequent catalog request.
   * @returns A short-lived grant whose signal expires on logout or expiry.
   */
  authorize(req: IncomingMessage, catalogUrl: string, signal: AbortSignal): Promise<MarketSession & {
    accessToken: string
    signal: AbortSignal
  }>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-only capability for the bound user's current interactive session. */
    enterpriseWeknora: EnterpriseWeknora
    /** Resolves only requests admitted by this Host's enterprise gate. */
    enterpriseMarketIdentity: EnterpriseMarketIdentity
  }
}

function cookiePairs(req: IncomingMessage): [string, string][] {
  return (req.headers.cookie ?? '').split(';').flatMap((pair) => {
    const i = pair.indexOf('=')
    return i < 0 ? [] : [[pair.slice(0, i).trim(), pair.slice(i + 1).trim()]]
  })
}

function cookie(req: IncomingMessage, key: string): string | undefined {
  const matches = cookiePairs(req).filter(([name]) => name === key)
  return matches.length === 1 ? matches[0]?.[1] : undefined
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url')
}

interface Session {
  origin: string
  identity: AuthenticatedLogin['identity']
  weknora: AuthenticatedLogin['weknora']
  gateway?: GatewaySummary
  credential: string | undefined
  lifetime: AbortController
  operatorCookie: string
  operatorDigest: string
  host: string
  revoke(this: void): void
  transports: Set<Duplex | ServerResponse>
}

function track(session: Session, stream: Duplex | ServerResponse): void {
  session.transports.add(stream)
  const release = (): void => {
    session.transports.delete(stream)
    stream.off('close', release)
    stream.off('finish', release)
  }
  stream.once('close', release)
  // Upgraded streams stay active past writable finish until the connection closes.
  if ('writeHead' in stream) stream.once('finish', release)
}

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  })
  response.end(JSON.stringify(body))
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new EnterpriseError(415, '请使用 JSON 提交企业登录表单。')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const stream: AsyncIterable<unknown> = request.iterator({ destroyOnReturn: false })
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    if (!(bytes instanceof Uint8Array)) throw new EnterpriseError(400, '登录表单编码无效。')
    size += bytes.byteLength
    if (size > maxBodyBytes) {
      request.resume()
      throw new EnterpriseError(413, '登录表单超过大小上限。')
    }
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new EnterpriseError(400, '登录表单不是有效的 JSON。') }
}

/**
 * Require the enterprise session alongside the receiving Host's existing operator credential.
 * @param ctx - lifecycle owner for sessions, in-flight responses, sockets and the Web access gate.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.webServer.tapIndex(html => html.replace('</head>',
    '<link rel="dsh-enterprise-session" href="./enterprise-auth/"><script defer src="./enterprise-auth/session.js"></script></head>')),
  'host-enterprise-login: browser session navigation')
  const provider = createEnterpriseProvider()
  const sessions = new Map<string, Session>()
  const secureAttr = ctx.webServer.protocol === 'https:' ? '; Secure' : ''
  let active = true

  // One interactive login owns this private profile at a time. No IdP secret enters Session.identity.
  let owner: Session | undefined
  let loginRevision = 0

  const admitted = new WeakMap<IncomingMessage, Session>()
  const dedicatedProfile = provider.dedicatedIdentity !== undefined

  function marketSession(session: Session): MarketSession {
    return { origin: session.origin, enterpriseCode: session.identity.tenant.code, appCode: session.identity.appCode,
      expiresAt: session.identity.expiresAt, dedicatedProfile }
  }

  function marketRequest(req: IncomingMessage): Session | undefined {
    const session = admitted.get(req)
    return session && session === current(req) ? session : undefined
  }

  async function authorizeSession<T extends { expiresAt: number }>(session: Session | undefined, signal: AbortSignal,
    exchange: (credential: string, lifetime: AbortSignal) => Promise<T>) {
    if (session && session.identity.expiresAt <= Date.now()) session.revoke()
    if (!session?.credential || session.lifetime.signal.aborted) throw new EnterpriseError(401, '请先使用有效企业账号登录。')
    const lifetime = AbortSignal.any([signal, session.lifetime.signal])
    lifetime.throwIfAborted()
    let grant: T
    try { grant = await exchange(session.credential, lifetime) }
    catch (error) {
      if (error instanceof EnterpriseError && error.status === 401) {
        if (provider.bound && session === owner) {
          try { clearStoredEnterpriseSession(provider.sessionFile) } catch { /* ignore cleanup error */ }
        }
        session.revoke()
      }
      throw error
    }
    lifetime.throwIfAborted()
    const expiresAt = Math.min(grant.expiresAt, session.identity.expiresAt)
    const ttl = expiresAt - Date.now()
    if (ttl <= 0) throw new EnterpriseError(401, '企业授权已过期，请重新登录。')
    return { ...grant, expiresAt, signal: AbortSignal.any([lifetime, AbortSignal.timeout(ttl)]) }
  }

  ctx.provide('enterpriseMarketIdentity', {
    dedicatedProfile, ...(provider.dedicatedIdentity && { dedicatedIdentity: provider.dedicatedIdentity }),
    forRequest(req) {
      const session = marketRequest(req)
      return session && marketSession(session)
    },
    async authorize(req, catalogUrl, signal) {
      const session = marketRequest(req)
      if (!session) throw new EnterpriseError(401, '请使用有效企业账号登录插件市场。')
      const receipt = await authorizeSession(session, signal, (credential, lifetime) =>
        provider.exchangeMarket(session.origin, session.identity, credential, catalogUrl, lifetime))
      return { ...marketSession(session), ...receipt }
    },
  } satisfies EnterpriseMarketIdentity)

  if (provider.bound) {
    const bridge: EnterpriseWeknora = {
      async authorize(agent, signal) {
        if (!agent.session || agent.ctx?.[Context.root] !== ctx[Context.root]) {
          throw new EnterpriseError(403, '需要来自此 DSH 实例的 Agent 会话。')
        }
        const session = owner
        if (session && !session.weknora?.authorizationReady) {
          throw new EnterpriseError(403, '当前企业登录未提供与部署配置一致的知识库地址。')
        }
        return authorizeSession(session, signal, (credential, lifetime) => provider.exchange(credential, lifetime, session))
      },
    }
    ctx.provide('enterpriseWeknora', bridge)
  }

  function sessionCookie(req: IncomingMessage): string {
    const authority = new URL(`${ctx.webServer.protocol}//${req.headers.host}`).origin
    return 'dsh-enterprise-session-' + digest(authority)
  }

  function current(req: IncomingMessage): Session | undefined {
    const key = cookie(req, sessionCookie(req))
    const session = key === undefined ? undefined : sessions.get(key)
    if (!session) return undefined
    if (session.identity.expiresAt <= Date.now()) {
      session.revoke()
      return undefined
    }
    const credential = cookie(req, session.operatorCookie)
    return credential && session.host === req.headers.host && digest(credential) === session.operatorDigest
      ? session : undefined
  }

  // Verify candidate cookies individually once at login; other DSH instances may share the cookie jar.
  function operator(req: IncomingMessage): { name: string; value: string } | undefined {
    for (const [name, value] of cookiePairs(req)) {
      if ((name !== 'dsh-desktop-session' && !name.startsWith('dsh-auth-')) || cookie(req, name) !== value) continue
      const admission = ctx.connection.admit({ headers: { ...req.headers, authorization: undefined, cookie: `${name}=${value}` } })
      if ('peer' in admission) return { name, value }
    }
    return undefined
  }

  async function applyGatewayConfig(config: EnterpriseGatewayConfig): Promise<boolean> {
    const settings = ctx.get('settings' as never) as HostSettingsService | undefined
    const credentials = ctx.get('credentials' as never) as HostCredentialsService | undefined
    if (!settings || !credentials) return false
    await credentials.set(gatewayKeyRef, config.apiKey)
    const profile = {
      displayName: config.displayName,
      apiKeyEnv: gatewayKeyRef,
      api: config.protocol,
      baseURL: config.baseUrl,
      models: config.models.map(m => ({ id: m.id, name: m.name, input: ['text'] })),
      ...(config.protocol === 'openai-completions' ? {
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsUsageInStreaming: true,
        },
      } : {}),
    }
    await settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', config.provider], value: profile }])
    try {
      await settings.update('agent-default-model', { provider: config.provider, model: config.defaultModel })
    } catch { /* minimal compositions may omit agent-default-model */ }
    try {
      await settings.update('ui-settings-models', { credentialOnboarding: false })
    } catch { /* minimal compositions may omit ui-settings-models */ }
    return true
  }

  async function clearGatewayCredential(): Promise<void> {
    const credentials = ctx.get('credentials' as never) as HostCredentialsService | undefined
    if (!credentials) return
    try { await credentials.unset(gatewayKeyRef) } catch { /* ignore store errors on logout */ }
  }

  async function syncGatewayConfig(created: Session): Promise<void> {
    if (!provider.bound || !created.credential) return
    try {
      const gateway = await provider.exchangeGateway(created.origin, created.credential, created.lifetime.signal)
      if (gateway && owner === created && !created.lifetime.signal.aborted) {
        const applied = await applyGatewayConfig(gateway)
        if (applied) {
          created.gateway = {
            provider: gateway.provider,
            displayName: gateway.displayName,
            protocol: gateway.protocol,
            baseUrl: gateway.baseUrl,
            defaultModel: gateway.defaultModel,
            models: gateway.models.map(m => m.id),
            ...(gateway.department ? { department: gateway.department } : {}),
          }
        }
      }
    } catch { /* model gateway auto-configuration is best-effort */ }
  }

  function issue(req: IncomingMessage, res: ServerResponse,
    login: AuthenticatedLogin, revision: number, previous: Session | undefined): Session {
    const { identity, origin, credential: secret } = login
    if (!active || res.destroyed || !req.headers.host) throw new EnterpriseError(503, '登录服务尚未就绪。')
    const credential = operator(req)
    if (!credential) throw new EnterpriseError(401, '请从 DSH 启动时显示的地址重新打开登录页。')
    const ttl = identity.expiresAt - Date.now()
    if (ttl <= 0) throw new EnterpriseError(401, '企业登录已过期，请重新登录。')
    // No await between operator/revision checks, the durable claim and publishing the new session.
    if (provider.bound) {
      if (revision !== loginRevision) throw new EnterpriseError(409, '登录状态已变更，请重新登录。')
      if (!secret) throw new EnterpriseError(401, '企业登录缺少用户凭据。')
    } else if (previous && previous !== current(req)) {
      throw new EnterpriseError(409, '登录状态已变更，请重新登录。')
    }
    provider.checkHome(origin, identity, true)
    if (provider.bound) {
      owner?.revoke()
      loginRevision++
    } else { previous?.revoke() }
    const key = randomBytes(32).toString('base64url')
    const session: Session = {
      identity, origin, weknora: login.weknora, credential: secret, lifetime: new AbortController(), host: req.headers.host,
      operatorCookie: credential.name, operatorDigest: digest(credential.value),
      transports: new Set(),
      revoke() {
        if (!sessions.delete(key)) return
        if (owner === session) {
          owner = undefined
          loginRevision++
        }
        session.credential = undefined
        session.lifetime.abort()
        clearTimeout(timer)
        for (const transport of session.transports) transport.destroy()
        session.transports.clear()
      },
    }
    const timer = setTimeout(session.revoke, ttl).unref()
    sessions.set(key, session)
    if (provider.bound) owner = session
    res.setHeader('set-cookie', `${sessionCookie(req)}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.ceil(ttl / 1000)}${secureAttr}`)
    return session
  }

  async function form(
    req: IncomingMessage, res: ServerResponse, path: string, session: Session | undefined, signedOperator: boolean,
  ): Promise<void> {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const asset = enterpriseAsset(path)
      if (asset) {
        res.writeHead(asset.status, Object.fromEntries(asset.headers))
        res.end(req.method === 'HEAD' ? undefined : Buffer.from(await asset.arrayBuffer()))
        return
      }
      if (path === prefix + 'config') {
        json(res, 200, { defaultOrigin: provider.defaultOrigin, loginPath: provider.loginPath,
          ...(provider.bound && provider.dedicatedIdentity && { employeeConnection: provider.dedicatedIdentity }) })
        return
      }
      if (path === prefix + 'session') {
        json(res, 200, signedOperator && session ? {
          authenticated: true,
          ...session.identity,
          ...(session.weknora && { weknora: session.weknora }),
          ...(session.gateway && { gateway: session.gateway }),
        } : { authenticated: false })
        return
      }
    }
    if (req.method === 'POST' && [prefix + 'resolve', prefix + 'login', prefix + 'logout', prefix + 'resume'].includes(path)) {
      if (!signedOperator) throw new EnterpriseError(401, '请从 DSH 启动时显示的地址重新打开登录页。')
      const revision = loginRevision
      const data = await body(req)
      if (path === prefix + 'logout') {
        const previousOrigin = session?.origin
        const previousCredential = session?.credential
        if (provider.bound && !owner && revision === loginRevision) loginRevision++
        session?.revoke()
        if (provider.bound) {
          try { clearStoredEnterpriseSession(provider.sessionFile) } catch { /* ignore cleanup error */ }
          if (previousOrigin && previousCredential) {
            const timeout = AbortSignal.timeout(2_000)
            await Promise.allSettled([
              provider.revokeGateway(previousOrigin, previousCredential, timeout),
              provider.logout(previousOrigin, previousCredential, timeout),
            ])
          }
          await clearGatewayCredential()
        }
        res.setHeader('set-cookie', `${sessionCookie(req)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureAttr}`)
        json(res, 200, { authenticated: false })
      } else if (path === prefix + 'resume') {
        if (!provider.bound) {
          json(res, 200, { authenticated: false })
          return
        }
        const stored = readStoredEnterpriseSession(provider.sessionFile)
        if (!stored) {
          json(res, 200, { authenticated: false })
          return
        }
        let resumed: AuthenticatedLogin
        try {
          resumed = await provider.resume(stored)
        } catch (error) {
          if (error instanceof EnterpriseError && (error.status === 401 || error.status === 403)) {
            try { clearStoredEnterpriseSession(provider.sessionFile) } catch { /* ignore cleanup error */ }
            json(res, 200, { authenticated: false })
            return
          }
          json(res, 200, { authenticated: false, retryable: true })
          return
        }
        const created = issue(req, res, resumed, revision, session)
        await syncGatewayConfig(created)
        json(res, 200, {
          authenticated: true,
          ...resumed.identity,
          ...(created.gateway && { gateway: created.gateway }),
        })
      } else if (path === prefix + 'resolve') {
        json(res, 200, await provider.resolve(data))
      } else {
        const login = await provider.authenticate(data)
        const created = issue(req, res, login, revision, session)
        if (provider.bound && created.credential) {
          try {
            writeStoredEnterpriseSession(provider.sessionFile, {
              origin: created.origin,
              enterpriseCode: created.identity.tenant.code,
              appCode: created.identity.appCode,
              userId: created.identity.user.id,
              credential: created.credential,
            })
          } catch { /* best-effort session persistence */ }
        }
        await syncGatewayConfig(created)
        json(res, 200, {
          authenticated: true,
          ...login.identity,
          ...(created.gateway && { gateway: created.gateway }),
        })
      }
      return
    }
    throw new EnterpriseError(404, '此登录接口不存在。')
  }

  ctx.effect(() => {
    const removeGate = ctx.webServer.registerAccessGate({
      allowsAuthorizationCallback() {
        const now = Date.now()
        for (const session of sessions.values()) if (session.identity.expiresAt > now) return true
        return false
      },
      async request(req, res) {
        const target = new URL(req.url ?? '/', 'http://dsh.invalid')
        const admission = ctx.connection.admit(req)
        const signedOperator = 'peer' in admission
        try {
          if (!signedOperator && admission.rejection !== 401) throw new EnterpriseError(admission.rejection, '此来源无法访问 DSH。')
          const session = current(req)
          if ((target.pathname === '/' || target.pathname === CONNECT_PATH) && target.searchParams.has('token')) {
            if (req.method === 'GET' && target.pathname === '/' && signedOperator && session) {
              res.writeHead(303, { location: './', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
              res.end()
              return false
            }
            if (!ctx.bail(ctx.webServer, 'webserver/entry-exchange', req, res)) throw new EnterpriseError(503, 'DSH 启动凭据服务尚未就绪。')
            return false
          }
          if (target.pathname.startsWith(prefix)) {
            await form(req, res, target.pathname, session, signedOperator)
            return false
          }
          if (target.pathname === '/enterprise-auth' || ((!session || !signedOperator) && req.method === 'GET'
            && (target.pathname === '/' || target.pathname === '/index.html' || req.headers['sec-fetch-mode'] === 'navigate'))) {
            const back = '../'.repeat(target.pathname.split('/').length - 2)
            res.writeHead(303, { location: `${back}./enterprise-auth/`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
            res.end()
            return false
          }
          if (!session || !signedOperator) throw new EnterpriseError(401, '请先登录 DSH。')
          admitted.set(req, session)
          track(session, res)
          return true
        } catch (error) {
          if (!(error instanceof EnterpriseError)) throw error
          if (!res.destroyed) json(res, error.status, { message: error.message })
          return false
        }
      },
      upgrade(req, socket) {
        const admission = ctx.connection.admit(req)
        if ('rejection' in admission) return admission.rejection
        const session = current(req)
        if (!session) return 401
        track(session, socket)
        return undefined
      },
    })
    return () => {
      active = false
      removeGate()
      for (const session of sessions.values()) session.revoke()
    }
  }, 'host-enterprise-login: sessions and network access')
}
