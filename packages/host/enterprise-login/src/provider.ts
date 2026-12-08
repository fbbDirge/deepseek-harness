import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { matchesEmployeeHome } from './employee-home.ts'

/** The fixed enterprise API contract used by the host and non-interactive profiles. */
const paths = {
  resolve: '/api/enterprise/resolve',
  login: '/api/enterprise/login',
  logout: '/api/enterprise/logout',
  session: '/api/enterprise/session',
  weknora: '/api/enterprise/weknora/session',
  market: '/api/enterprise/market/session',
  gateway: '/api/enterprise/gateway/session',
  gatewayRevoke: '/api/enterprise/gateway/revoke',
} as const

/** A status and a public message suitable for the local login page. */
export class EnterpriseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function field(value: unknown, maxLength = 128): string {
  return typeof value === 'string' && value.length <= maxLength ? value.trim() : ''
}

/** Only a service origin may be supplied. Plain HTTP is reserved for loopback development. */
export function enterpriseOrigin(value: unknown): string {
  const text = field(value, 2048)
  const absolute = /^[a-z][a-z\d+.-]*:\/\//iu.test(text) ? text : `https://${text}`
  if (/^https?:\/\/[^/@?#\\\s]+\/?$/iu.test(absolute)) {
    try {
      const url = new URL(absolute)
      if (url.protocol === 'https:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return url.origin
    } catch { /* report a single validation error for malformed origins */ }
  }
  throw new EnterpriseError(400, '请输入 HTTPS 服务域名；本机测试可使用 http://127.0.0.1 加端口。')
}

function invalidResponse(): never {
  throw new EnterpriseError(502, '企业服务响应格式错误，请联系管理员。')
}

function tenantResult(result: Record<string, unknown>, enterpriseCode?: string, requestedApp?: string) {
  const tenant = record(result.tenant)
  const code = field(tenant.code)
  const name = field(tenant.name, 256)
  const appCode = field(result.appCode)
  if (!code || !name || !appCode || (enterpriseCode && code !== enterpriseCode) || (requestedApp && requestedApp !== appCode)) {
    return invalidResponse()
  }
  return { tenant: { code, name }, appCode }
}

function verifiedIdentity(result: Record<string, unknown>, enterpriseCode?: string, appCode?: string) {
  const resolved = tenantResult(result, enterpriseCode, appCode)
  const user = record(result.user)
  const id = field(user.id, 256)
  const name = field(user.name, 256)
  const expiry = result.expiresAt
  if (!id || user.id !== id || !name || typeof expiry !== 'number' || !Number.isSafeInteger(expiry)) return invalidResponse()
  const now = Date.now()
  if (expiry <= now) throw new EnterpriseError(401, '企业登录已过期，请重新登录。')
  return { ...resolved, user: { id, name }, expiresAt: Math.min(expiry, now + 8 * 60 * 60 * 1000) }
}

/** Model gateway configuration auto-provisioned for the signed-in employee. */
export interface EnterpriseGatewayConfig {
  provider: string
  displayName: string
  protocol: 'openai-completions' | 'anthropic-messages'
  baseUrl: string
  apiKey: string
  defaultModel: string
  models: { id: string; name: string }[]
  department?: string
  expiresAt?: number
}

function gatewayBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//iu.test(value) || /[?#\s\\]/u.test(value)) throw new Error()
  const url = new URL(value)
  const loopback = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname)
  const path = url.pathname.replace(/\/+$/u, '')
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || !path) throw new Error()
  return url.origin + path
}

function parseGatewayConfig(data: Record<string, unknown>, credential: string): EnterpriseGatewayConfig | undefined {
  if (data.enabled !== true) return undefined
  let baseUrl: string
  try { baseUrl = gatewayBaseUrl(data.baseUrl) } catch { return undefined }
  const protocol = data.protocol === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions'
  const apiKey = typeof data.apiKey === 'string' && /^[\x21-\x7e]{1,8192}$/u.test(data.apiKey) && data.apiKey !== credential
    ? data.apiKey : ''
  if (!apiKey) return undefined
  const rawModels = Array.isArray(data.models) ? data.models : []
  const seen = new Set<string>()
  const models: { id: string; name: string }[] = []
  for (const item of rawModels) {
    if (models.length >= 100) break
    const rec = typeof item === 'string' ? { id: item, name: item } : record(item)
    const id = field(rec.id, 128)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = field(rec.name, 128) || id
    models.push({ id, name })
  }
  const firstModel = models[0]
  if (!firstModel) return undefined
  const requestedDefault = field(data.defaultModel, 128)
  const defaultModel = requestedDefault && seen.has(requestedDefault) ? requestedDefault : firstModel.id
  const rawProvider = field(data.provider, 64)
  const provider = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(rawProvider) ? rawProvider : 'enterprise-gateway'
  const displayName = field(data.displayName, 128) || '企业模型网关'
  const department = field(data.department, 128) || undefined
  const expiresAt = typeof data.expiresAt === 'number' && Number.isSafeInteger(data.expiresAt) ? data.expiresAt : undefined
  return {
    provider,
    displayName,
    protocol,
    baseUrl,
    apiKey,
    defaultModel,
    models,
    ...(department ? { department } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  }
}

/** Deployment-only target for a dedicated Host/profile. */
export interface WeknoraBinding {
  origin: string
  enterpriseCode: string
  appCode: string
  userId: string
  baseUrl: string
}

function apiRoot(value: unknown): string {
  if (typeof value !== 'string' || !/^https?:\/\//iu.test(value) || /[?#\s\\]/u.test(value)) throw new Error()
  const url = new URL(value)
  const loopback = ['localhost', '[::1]'].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname)
  const path = url.pathname.replace(/\/+$/u, '')
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || !/\/api\/v\d+$/u.test(path)) throw new Error()
  return url.origin + path
}

interface EnterpriseApp {
  origin: string
  enterpriseCode: string
  appCode: string
}

function enterpriseApp(input: Record<string, unknown>): EnterpriseApp {
  const origin = enterpriseOrigin(input.origin)
  const enterpriseCode = field(input.enterpriseCode)
  const appCode = field(input.appCode)
  if (!enterpriseCode || !appCode || enterpriseCode !== input.enterpriseCode || appCode !== input.appCode) throw new Error()
  return { origin, enterpriseCode, appCode }
}

function bindingFromEnv(value: string | undefined): WeknoraBinding | undefined {
  if (value === undefined) return undefined
  try {
    const input = record(JSON.parse(value))
    const userId = field(input.userId, 256)
    if (!userId || userId !== input.userId) throw new Error()
    return { ...enterpriseApp(input), baseUrl: apiRoot(input.baseUrl), userId }
  } catch {
    throw new EnterpriseError(503, 'DSH_ENTERPRISE_WEKNORA_BINDING 需要有效的企业身份和完整 WeKnora API 地址。')
  }
}

interface MarketBinding extends EnterpriseApp {
  weknoraBaseUrl?: string
}

function marketBindingFromEnv(value: string | undefined): MarketBinding | undefined {
  if (value === undefined) return undefined
  try {
    const input = record(JSON.parse(value))
    return { ...enterpriseApp(input), ...(input.weknoraBaseUrl === undefined ? {} : { weknoraBaseUrl: apiRoot(input.weknoraBaseUrl) }) }
  } catch { throw new EnterpriseError(503, 'DSH_ENTERPRISE_MARKET_BINDING 需要有效的企业来源、编码、应用及可选的 WeKnora API 地址。') }
}

function marketCatalog(value: unknown, allowHttp: boolean): string | undefined {
  if (typeof value !== 'string' || value.length > 4096 || !/^https?:\/\//iu.test(value) || /[?#\s\\]/u.test(value)) return undefined
  try {
    const url = new URL(value)
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    const permittedHttp = url.protocol === 'http:' && (local || allowHttp)
    if (url.pathname.endsWith('/') || url.username || url.password || (url.protocol !== 'https:' && !permittedHttp)) return undefined
    return url.href
  } catch { return undefined }
}

function deniedBinding(): never {
  throw new EnterpriseError(403, '此 DSH 实例仅允许绑定的企业账号、应用和服务。')
}

function tokenField(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/u.test(value)) return invalidResponse()
  return value
}

function shortGrant(data: Record<string, unknown>, credential: string) {
  const accessToken = tokenField(data.accessToken)
  const expiresAt = data.expiresAt
  const now = Date.now()
  const latestLocalExpiry = now + 300_000
  // The issuer timestamps grants in whole seconds and can run slightly ahead of the Host.
  if (accessToken === credential || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)
    || expiresAt <= now || expiresAt > latestLocalExpiry + 1_000) return invalidResponse()
  return { accessToken, expiresAt: Math.min(expiresAt, latestLocalExpiry) }
}

async function readResult(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader()
  if (!reader) return invalidResponse()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > 32_768) {
      await reader.cancel()
      return invalidResponse()
    }
    chunks.push(value)
  }
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch { return invalidResponse() }
}

async function request(origin: string, path: string, init: RequestInit): Promise<Record<string, unknown>> {
  try {
    const timeout = AbortSignal.timeout(8000)
    const response = await fetch(new URL(path, origin), {
      ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
    })
    if (response.status === 200) return await readResult(response)
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403) throw new EnterpriseError(response.status, '企业认证失败，请检查账号或应用访问权限。')
    if (response.status === 404 && path === paths.resolve) throw new EnterpriseError(404, '未找到此企业或应用，请检查编码。')
    if (response.status === 429) throw new EnterpriseError(429, '请求过于频繁，请稍后重试。')
    throw new EnterpriseError(502, '企业服务请求失败，请检查服务地址与接口配置。')
  } catch (error) {
    init.signal?.throwIfAborted()
    if (error instanceof EnterpriseError) throw error
    throw new EnterpriseError(502, '无法连接企业服务，请检查服务地址或稍后重试。')
  }
}

function post(origin: string, path: string, body: Record<string, string>) {
  return request(origin, path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

/** Trust originates with the DSH deployment. A browser may choose among its configured service origins. */
export function createEnterpriseProvider(origins = process.env.DSH_ENTERPRISE_ORIGINS ?? '', bindingJson = process.env.DSH_ENTERPRISE_WEKNORA_BINDING) {
  const binding = bindingFromEnv(bindingJson)
  const profileMode = process.env.DSH_ENTERPRISE_WEKNORA_PROFILE_MODE
  if (profileMode !== undefined && profileMode !== '' && profileMode !== 'employee') {
    throw new EnterpriseError(503, 'DSH_ENTERPRISE_WEKNORA_PROFILE_MODE 的有效值为 employee。')
  }
  const employeeHome = profileMode === 'employee'
  const privateProfile = !!binding || employeeHome
  const ownerFile = dshPath('state', 'enterprise-login', 'employee.json')
  const sessionFile = dshPath('state', 'enterprise-login', 'session.json')
  const marketEnabled = process.env.DSH_ENTERPRISE_MARKET_MODE === 'enterprise'
  const marketBinding = marketEnabled ? marketBindingFromEnv(process.env.DSH_ENTERPRISE_MARKET_BINDING) : undefined
  if (binding && marketBinding && (binding.origin !== marketBinding.origin || binding.enterpriseCode !== marketBinding.enterpriseCode
    || binding.appCode !== marketBinding.appCode)) throw new EnterpriseError(503, '企业知识库与插件市场必须绑定同一企业来源和应用。')
  if (binding && marketBinding?.weknoraBaseUrl && binding.baseUrl !== marketBinding.weknoraBaseUrl) {
    throw new EnterpriseError(503, '员工与企业配置需要使用相同的 WeKnora API 地址。')
  }
  const requiredApp = binding ?? marketBinding
  const marketUrl = marketEnabled
    ? marketCatalog(process.env.DSH_ENTERPRISE_MARKET_URL?.trim(), process.env.DSH_ENTERPRISE_MARKET_ALLOW_HTTP === 'true')
    : undefined
  if (marketEnabled && !marketUrl) throw new EnterpriseError(503, 'DSH_ENTERPRISE_MARKET_URL 需要有效的完整企业插件目录地址。')
  const trusted = new Set(origins.split(',').map(s => s.trim()).filter(Boolean).map(enterpriseOrigin))
  if (requiredApp && trusted.size && !trusted.has(requiredApp.origin)) {
    throw new EnterpriseError(503, '绑定的企业服务域名未列入 DSH_ENTERPRISE_ORIGINS。')
  }
  const defaultOrigin = requiredApp?.origin ?? [...trusted][0] ?? ''

  function selectOrigin(input: unknown) {
    if (!defaultOrigin) throw new EnterpriseError(503, '管理员尚未设置 DSH_ENTERPRISE_ORIGINS 企业服务域名。')
    const origin = enterpriseOrigin(input === undefined || input === '' ? defaultOrigin : input)
    if (requiredApp && origin !== requiredApp.origin) return deniedBinding()
    if (!requiredApp && !trusted.has(origin)) throw new EnterpriseError(403, '此服务域名未列入部署方的可信域名。')
    return origin
  }

  function connection(input: Record<string, unknown>) {
    const origin = selectOrigin(input.domain)
    const enterpriseCode = field(input.enterpriseCode)
    const appCode = input.appCode === undefined ? '' : field(input.appCode)
    if (!enterpriseCode || (input.appCode !== undefined && input.appCode !== '' && !appCode)) {
      throw new EnterpriseError(400, '请输入有效的企业编码和应用编码。')
    }
    if (requiredApp && (enterpriseCode !== requiredApp.enterpriseCode || (appCode && appCode !== requiredApp.appCode))) {
      return deniedBinding()
    }
    return { origin, enterpriseCode, appCode: appCode || requiredApp?.appCode || '' }
  }

  function checkIdentity(data: Record<string, unknown>, enterpriseCode?: string, appCode?: string) {
    const identity = verifiedIdentity(data, enterpriseCode, appCode)
    if (requiredApp && (record(data.tenant).code !== requiredApp.enterpriseCode || data.appCode !== requiredApp.appCode)) {
      return deniedBinding()
    }
    if (binding && record(data.user).id !== binding.userId) return deniedBinding()
    return identity
  }

  function checkHome(origin: string, identity: ReturnType<typeof verifiedIdentity>, interactive: boolean) {
    const owner = { origin, enterpriseCode: identity.tenant.code, appCode: identity.appCode, userId: identity.user.id }
    let matches: boolean
    try {
      matches = matchesEmployeeHome(ownerFile, owner, employeeHome ? (interactive ? 'claim' : 'deny') : 'allow')
    } catch { throw new EnterpriseError(503, '无法读取或保存员工实例归属，请联系管理员。') }
    if (!matches) throw new EnterpriseError(403, '此员工实例需要使用其专属企业账号登录。')
  }

  function weknoraSettings(data: Record<string, unknown>) {
    const pinned = binding?.baseUrl ?? (employeeHome ? marketBinding?.weknoraBaseUrl : undefined)
    let reported: string | undefined
    if (data.weknora !== undefined) {
      try { reported = apiRoot(record(data.weknora).baseUrl) } catch {
        return pinned ? { baseUrl: pinned, authorizationReady: false } : undefined
      }
    }
    const baseUrl = pinned ?? reported ?? marketBinding?.weknoraBaseUrl
    return baseUrl ? { baseUrl, authorizationReady: privateProfile && (!pinned || !reported || reported === pinned) } : undefined
  }

  async function authenticate(body: unknown) {
    const input = record(body)
    const { origin, enterpriseCode, appCode } = connection(input)
    const account = field(input.account, 320)
    const password = input.password
    if (!appCode || !account || typeof password !== 'string' || !password || password.length > 4096) {
      throw new EnterpriseError(400, '请先解析企业，并输入账号和密码。')
    }
    const data = await post(origin, paths.login, { enterpriseCode, appCode, account, password })
    const identity = checkIdentity(data, enterpriseCode, appCode)
    const credential = privateProfile || marketEnabled ? tokenField(data.accessToken) : undefined
    return { identity, origin, weknora: weknoraSettings(data), credential }
  }

  return {
    bound: privateProfile,
    sessionFile,
    checkHome,
    dedicatedIdentity: requiredApp && Object.freeze({
      origin: requiredApp.origin, enterpriseCode: requiredApp.enterpriseCode, appCode: requiredApp.appCode,
    }),
    defaultOrigin,
    loginPath: paths.login,
    async resolve(body: unknown) {
      const { origin, enterpriseCode, appCode } = connection(record(body))
      return tenantResult(await post(origin, paths.resolve, { enterpriseCode, appCode }), enterpriseCode, appCode)
    },
    authenticate,
    async resume(
      stored: { origin: string; enterpriseCode: string; appCode: string; userId: string; credential: string },
      signal?: AbortSignal,
    ) {
      const origin = selectOrigin(stored.origin)
      const data = await request(origin, paths.session, {
        ...(signal ? { signal } : {}),
        headers: { Authorization: `Bearer ${stored.credential}` },
      })
      const identity = checkIdentity(data, stored.enterpriseCode, stored.appCode)
      if (identity.user.id !== stored.userId) return deniedBinding()
      checkHome(origin, identity, false)
      return { identity, origin, weknora: weknoraSettings(data), credential: stored.credential }
    },
    async logout(origin: string, credential: string, signal?: AbortSignal): Promise<void> {
      try {
        await request(selectOrigin(origin), paths.logout, {
          method: 'POST',
          ...(signal ? { signal } : {}),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
          body: '{}',
        })
      } catch { /* best-effort revocation on logout */ }
    },
    async login(body: unknown) { return (await authenticate(body)).identity },
    async exchange(credential: string, signal: AbortSignal, login?: Awaited<ReturnType<typeof authenticate>>) {
      const expected = binding ?? (employeeHome && login?.weknora?.authorizationReady ? {
        origin: selectOrigin(login.origin), enterpriseCode: login.identity.tenant.code, appCode: login.identity.appCode,
        userId: login.identity.user.id, baseUrl: login.weknora.baseUrl,
      } : undefined)
      if (!expected) throw new EnterpriseError(403, '当前员工会话缺少可信知识库地址。')
      const data = await request(expected.origin, paths.weknora, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
        body: JSON.stringify({ audience: 'weknora', baseUrl: expected.baseUrl }),
      })
      if (data.audience !== 'weknora' || data.baseUrl !== expected.baseUrl
        || data.enterpriseCode !== expected.enterpriseCode || data.appCode !== expected.appCode
        || data.userId !== expected.userId) return invalidResponse()
      return { ...shortGrant(data, credential), baseUrl: expected.baseUrl }
    },
    async exchangeMarket(origin: string, identity: ReturnType<typeof verifiedIdentity>, credential: string,
      catalogUrl: string, signal: AbortSignal) {
      if (!marketEnabled || !marketUrl) throw new EnterpriseError(503, '管理员需要配置企业市场模式和目录地址。')
      if (catalogUrl !== marketUrl) throw new EnterpriseError(403, '此目录地址不在部署方的企业市场授权范围内。')
      const audience = 'dsh-enterprise-market'
      const data = await request(origin, paths.market, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
        body: JSON.stringify({ audience, catalogUrl: marketUrl }),
      })
      if (data.audience !== audience || data.catalogUrl !== marketUrl || data.enterpriseCode !== identity.tenant.code
        || data.appCode !== identity.appCode || data.userId !== identity.user.id) return invalidResponse()
      return shortGrant(data, credential)
    },
    async exchangeGateway(origin: string, credential: string, signal?: AbortSignal): Promise<EnterpriseGatewayConfig | undefined> {
      try {
        const data = await request(selectOrigin(origin), paths.gateway, {
          method: 'POST',
          ...(signal ? { signal } : {}),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
          body: '{}',
        })
        return parseGatewayConfig(data, credential)
      } catch {
        return undefined
      }
    },
    async revokeGateway(origin: string, credential: string, signal?: AbortSignal): Promise<void> {
      try {
        await request(selectOrigin(origin), paths.gatewayRevoke, {
          method: 'POST',
          ...(signal ? { signal } : {}),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
          body: '{}',
        })
      } catch { /* best-effort revocation on logout */ }
    },
    async verifyAccessToken(token: string | undefined, domain?: string) {
      if (!token || !/^[\x21-\x7e]{1,8192}$/u.test(token)) {
        throw new EnterpriseError(401, '请先获取企业访问令牌，并设置 DSH_ENTERPRISE_ACCESS_TOKEN。')
      }
      const origin = selectOrigin(domain)
      const identity = checkIdentity(await request(origin, paths.session, { headers: { Authorization: `Bearer ${token}` } }))
      checkHome(origin, identity, false)
      return identity
    },
  }
}

/** Validate the calling CLI process against the selected trusted enterprise service. */
export function verifyEnterpriseCommandSession() {
  return createEnterpriseProvider().verifyAccessToken(
    process.env.DSH_ENTERPRISE_ACCESS_TOKEN, process.env.DSH_ENTERPRISE_SERVICE_ORIGIN,
  )
}
