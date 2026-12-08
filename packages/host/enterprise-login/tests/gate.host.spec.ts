/** Public DSH requests cross both the real operator exchange and the enterprise sign-in. */
import { request, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import LocalCredentials from '@deepseek-ai/dsh-credentials-local'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import WebServer, { type WebEntryUrl } from '@deepseek-ai/dsh-host-webserver'
import * as Enterprise from '../src/index.ts'
import { startDemoService } from './demo-service.mjs'

async function launch(options?: Parameters<typeof startDemoService>[0], shared?: Awaited<ReturnType<typeof startDemoService>>) {
  const demo = shared ?? await startDemoService(options)
  if (!shared) onTestFinished(() => demo.close())
  vi.stubEnv('DSH_ENTERPRISE_ORIGINS', demo.origin)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const dir = await mkdtemp(join(tmpdir(), 'dsh-enterprise-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  ctx.provide('webAccessGateRequired', true)
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx.plugin(Connection).await()
  await ctx.plugin(LocalCredentials, { path: join(dir, 'test.yaml'), watch: false }).await()
  await ctx.plugin(Token, { cookieMaxAgeDays: 30 }).await()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/product', auth: 'anonymous',
    resource: async () => new Response('product'),
  }))
  const origin = ctx.webServer.getOrigin()
  const entries: WebEntryUrl[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', origin, entries)
  const entry = entries[0]!.url
  const get = (path: string, cookie = '') => fetch(new URL(path, origin), { headers: { cookie }, redirect: 'manual' })
  const post = (endpoint: string, body: object, cookie: string, extra?: Record<string, string>) => fetch(new URL('/enterprise-auth/' + endpoint, origin), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body), redirect: 'manual',
  })
  const payload = { domain: demo.origin, enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: demo.password }
  return { ctx, origin, entry, get, post, payload, dir, demo }
}

function issued(res: Response): string {
  const header = res.headers.getSetCookie()[0]
  expect(header).toContain('HttpOnly')
  return header!.split(';')[0]!
}

function connect(url: string, cookie: string): Promise<number | Duplex> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: { cookie, connection: 'Upgrade', upgrade: 'fixture' } })
    req.on('error', reject)
    req.on('response', (res) => { res.resume(); resolve(res.statusCode!) })
    req.on('upgrade', (_res, socket) => { socket.resume(); resolve(socket) })
    req.end()
  })
}

it('requires both credentials before product routes and fails closed while the gate is absent', async () => {
  const { ctx, get, post, payload, entry } = await launch()
  expect((await get('/product')).status).toBe(503)
  const gate = ctx.plugin(Enterprise)
  await gate.await()
  const root = await get('/')
  expect(root.headers.get('location'), String(root.status) + ' ' + await root.text()).toBe('./enterprise-auth/')
  expect((await get('/enterprise-auth/')).headers.get('content-type')).toContain('text/html')
  expect((await get('/product')).status).toBe(401)
  expect((await get('/api')).status).toBe(401)
  expect((await post('login', payload, '')).status).toBe(401)
  const launchRedirect = await get(entry)
  expect(launchRedirect.status).toBe(303)
  expect(launchRedirect.headers.get('location')).toBe('./')
  const operator = issued(launchRedirect)
  const apiEntry = new URL(entry)
  apiEntry.pathname = '/connect'
  const apiExchange = await get(apiEntry.href)
  expect(apiExchange.status).toBe(302)
  const apiOperator = issued(apiExchange)
  expect((await get('/product', apiOperator)).status).toBe(401)
  const apiSession = issued(await post('login', payload, apiOperator))
  expect((await get('/product', apiOperator + '; ' + apiSession)).status).toBe(200)
  expect((await get('/product', operator)).status).toBe(401)
  expect((await post('resolve', payload, operator)).status).toBe(200)
  expect((await post('login', payload, operator, { origin: 'https://other.invalid' })).status).toBe(403)
  expect((await post('login', { ...payload, password: 'invalid' }, operator)).status).toBe(401)
  const result = await post('login', payload, operator)
  expect(result.status).toBe(200)
  const enterprise = issued(result)
  const cookies = operator + '; ' + enterprise
  expect(await result.json()).toMatchObject({ authenticated: true, tenant: { code: 'DEMO' }, appCode: 'DSH' })
  expect((await get('/product', enterprise)).status).toBe(401)
  expect(await (await get('/product', cookies)).text()).toBe('product')
  expect((await get(entry, cookies)).headers.get('set-cookie')).toBeNull()
  const anotherOperator = issued(await get(entry))
  expect((await get('/product', anotherOperator + '; ' + enterprise)).status).toBe(401)
  const state: unknown = await (await get('/enterprise-auth/session', cookies)).json()
  expect(state).toMatchObject({ authenticated: true, user: { id: 'demo-user' } })
  if (!state || typeof state !== 'object' || !('expiresAt' in state) || typeof state.expiresAt !== 'number') {
    throw new Error('expected the active session expiry')
  }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(state.expiresAt + 1)
  try { expect((await get('/product', cookies)).status).toBe(401) } finally { clock.mockRestore() }
  await gate.dispose()
  expect((await get('/product', cookies)).status).toBe(503)
})

it('closes active streams and websocket upgrades when signing out', async () => {
  const { ctx, origin, get, post, payload, entry } = await launch()
  ctx.effect(() => ctx.webServer.registerUpgrade({ path: '/socket', auth: 'anonymous', handler(_req, socket) {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n')
  } }))
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/stream', handler(_req, res) { res.writeHead(200); res.write('hello') },
  }))
  const socketUrl = origin + '/socket'
  expect(await connect(socketUrl, '')).toBe(503)
  await ctx.plugin(Enterprise).await()
  const exchange = await get(entry)
  expect(exchange.status, await exchange.clone().text()).toBe(303)
  const operator = issued(exchange)
  expect(await connect(socketUrl, operator)).toBe(401)
  const enterprise = issued(await post('login', payload, operator))
  const cookies = operator + '; ' + enterprise
  const ws = await connect(socketUrl, cookies)
  if (typeof ws === 'number') throw new Error('expected a live transport')
  const closed = once(ws, 'close')
  const stream = await get('/stream', cookies)
  expect(stream.status).toBe(200)
  const denied = await post('logout', {}, cookies, { origin: 'https://other.invalid' })
  expect(denied.status).toBe(403)
  const logout = await post('logout', {}, cookies)
  expect(logout.headers.get('set-cookie')).toContain('Max-Age=0')
  await closed
  await expect(stream.text()).rejects.toThrow()
  expect(await connect(socketUrl, cookies)).toBe(401)
  expect(await (await get('/enterprise-auth/session', cookies)).json()).toEqual({ authenticated: false })
})

it('lets a pending OAuth handler validate its external-browser callback only during a live login', async () => {
  const { ctx, origin, get, post, payload, entry } = await launch()
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const enterprise = issued(await post('login', payload, operator))
  const complete = vi.fn()
  const remove = ctx.on('webserver/authorization-callback', async (req, res, next) => {
    const target = new URL(req.url!, origin)
    if (target.pathname !== '/oauth/callback') { await next(); return }
    if (target.searchParams.get('state') !== 'pending-state') { res.writeHead(400).end(); return }
    complete()
    res.writeHead(204).end()
  })
  const external = (path: string) => fetch(new URL(path, origin), { headers: { 'sec-fetch-site': 'cross-site' }, redirect: 'manual' })
  expect((await external('/oauth/callback?state=other')).status).toBe(400)
  expect((await external('/product')).status).toBe(403)
  expect(complete).not.toHaveBeenCalled()
  expect((await external('/oauth/callback?state=pending-state')).status).toBe(204)
  expect(complete).toHaveBeenCalledOnce()
  expect((await post('logout', {}, operator + '; ' + enterprise)).status).toBe(200)
  expect((await external('/oauth/callback?state=pending-state')).status).toBe(403)
  expect(complete).toHaveBeenCalledOnce()
  remove()
})

const kbRoot = 'https://kb.example/api/v1'
function bind(origin: string, userId = 'demo-user') {
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_BINDING', JSON.stringify({ origin, userId, enterpriseCode: 'DEMO', appCode: 'DSH', baseUrl: kbRoot }))
}
function fixtureGrant() {
  return { baseUrl: kbRoot, audience: 'weknora', userId: 'demo-user', enterpriseCode: 'DEMO', appCode: 'DSH',
    accessToken: 'test-grant', expiresAt: Date.now() + 60_000 }
}

it('only admits the pinned account and exposes no Host bridge in the default multi-session mode', async () => {
  const { ctx, get, post, payload, entry } = await launch()
  const defaultGate = ctx.plugin(Enterprise)
  await defaultGate.await()
  expect(ctx.get('enterpriseWeknora')).toBeUndefined()
  await defaultGate.dispose()
  bind(payload.domain, 'other-user')
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const login = await post('login', payload, operator)
  expect(login.status).toBe(403)
  expect(login.headers.get('set-cookie')).toBeNull()
  expect((await get('/product', operator)).status).toBe(401)
  expect(await (await get('/enterprise-auth/session', operator)).json()).toEqual({ authenticated: false })
})

it('issues private per-operation grants and revokes previous cookies, grants and in-flight exchanges on rotation and logout', async () => {
  const pause: { pending?: Promise<undefined> } = {}
  const exchange = vi.fn(async () => { await pause.pending; return fixtureGrant() })
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: exchange })
  bind(payload.domain)
  await ctx.plugin(Enterprise).await()
  const agent = { ctx, session: {} }
  const auth = () => ctx.enterpriseWeknora.authorize(agent, new AbortController().signal)
  await expect(auth()).rejects.toMatchObject({ status: 401 })
  const operator = issued(await get(entry))
  const response = await post('login', payload, operator)
  const cookies = operator + '; ' + issued(response)
  const expiresAt: unknown = expect.any(Number)
  const identity = { authenticated: true, tenant: { code: 'DEMO', name: '示例企业' }, appCode: 'DSH',
    user: { id: 'demo-user', name: '演示用户' }, expiresAt }
  expect(await response.json()).toEqual(identity)
  expect(await (await get('/enterprise-auth/session', cookies)).json()).toEqual({
    ...identity, weknora: { baseUrl: kbRoot, authorizationReady: true },
  })
  await expect(ctx.enterpriseWeknora.authorize({}, new AbortController().signal)).rejects.toMatchObject({ status: 403 })
  const otherHost = new Context()
  const otherGrant = ctx.enterpriseWeknora.authorize({ ctx: otherHost, session: {} }, new AbortController().signal)
  await expect(otherGrant).rejects.toMatchObject({ status: 403 })
  await otherHost.fiber.dispose()
  const [first, second] = await Promise.all([auth(), auth()])
  expect(exchange).toHaveBeenCalledTimes(2)
  expect(exchange.mock.calls[0]).toEqual([
    { tenant: identity.tenant, appCode: 'DSH', user: identity.user, expiresAt },
    { audience: 'weknora', baseUrl: kbRoot },
  ])
  expect(first).toMatchObject({ baseUrl: kbRoot, accessToken: 'test-grant' })
  expect(first.signal.aborted).toBe(false)
  const nextOperator = issued(await get(entry))
  const rotated = nextOperator + '; ' + issued(await post('login', payload, nextOperator))
  expect(first.signal.aborted && second.signal.aborted).toBe(true)
  expect((await get('/product', cookies)).status).toBe(401)
  expect((await get('/product', rotated)).status).toBe(200)
  // A stale logout from the old operator cannot revoke the active user.
  await post('logout', {}, cookies)
  const current = await auth()
  expect(current.signal.aborted).toBe(false)
  const stalled = Promise.withResolvers<undefined>()
  pause.pending = stalled.promise
  const rejected = expect(auth()).rejects.toThrow()
  try {
    await vi.waitFor(() => { expect(exchange).toHaveBeenCalledTimes(4) })
    const logout = await post('logout', {}, rotated)
    expect(await logout.json()).toEqual({ authenticated: false })
    expect(current.signal.aborted).toBe(true)
    await rejected
    await expect(auth()).rejects.toMatchObject({ status: 401 })
    expect((await get('/product', rotated)).status).toBe(401)
  } finally { stalled.resolve(undefined) }
})

it('an enterprise token expiring during the current login revokes leases and product access', async () => {
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: fixtureGrant })
  bind(payload.domain)
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const login = await post('login', payload, operator)
  const cookies = operator + '; ' + issued(login)
  const { expiresAt } = await login.json() as { expiresAt: number }
  const authorize = () => ctx.enterpriseWeknora.authorize({ ctx, session: {} }, new AbortController().signal)
  const grant = await authorize()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 10)
  try {
    await expect(authorize()).rejects.toMatchObject({ status: 401 })
    expect(grant.signal.aborted).toBe(true)
    expect((await get('/product', cookies)).status).toBe(401)
  } finally { clock.mockRestore() }
})

it.each(['bound', 'shared'])('logout supersedes a pending replacement login on a %s Host', async (mode) => {
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: fixtureGrant })
  if (mode === 'bound') bind(payload.domain)
  else {
    vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
    vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  }
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const first = await post('login', payload, operator)
  const cookies = operator + '; ' + issued(first)
  const realFetch = globalThis.fetch
  const started = Promise.withResolvers<undefined>()
  const proceed = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const result = await realFetch(url, init)
    if (url instanceof URL && url.href === payload.domain + '/api/enterprise/login') {
      started.resolve(undefined)
      await proceed.promise
    }
    return result
  })
  try {
    const pending = post('login', payload, cookies)
    await started.promise
    expect((await post('logout', {}, cookies)).status).toBe(200)
    proceed.resolve(undefined)
    const result = await pending
    expect(result.status).toBe(409)
    expect(result.headers.get('set-cookie')).toBeNull()
    expect((await get('/product', cookies)).status).toBe(401)
  } finally { proceed.resolve(undefined); fetcher.mockRestore() }
})

it('revokes the signed-in owner if the IdP rejects its original bearer on a later exchange', async () => {
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: fixtureGrant })
  bind(payload.domain)
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const cookies = operator + '; ' + issued(await post('login', payload, operator))
  const auth = () => ctx.enterpriseWeknora.authorize({ ctx, session: {} }, new AbortController().signal)
  const first = await auth()
  const realFetch = globalThis.fetch
  const denied = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    return url instanceof URL && url.href === payload.domain + '/api/enterprise/weknora/session'
      ? Promise.resolve(Response.json({}, { status: 401 })) : realFetch(url, init)
  })
  try {
    await expect(auth()).rejects.toMatchObject({ status: 401 })
    expect(first.signal.aborted).toBe(true)
    expect((await get('/product', cookies)).status).toBe(401)
  } finally { denied.mockRestore() }
})

it('expires a short grant without signing out the valid interactive identity', async () => {
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: () => ({ ...fixtureGrant(), expiresAt: Date.now() + 100 }) })
  bind(payload.domain)
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const cookies = operator + '; ' + issued(await post('login', payload, operator))
  const grant = await ctx.enterpriseWeknora.authorize({ ctx, session: {} }, new AbortController().signal)
  await vi.waitFor(() => { expect(grant.signal.aborted).toBe(true) })
  expect((await get('/product', cookies)).status).toBe(200)
})

it('keeps the bound destination visible but refuses tool grants if the identity service reports a different API', async () => {
  const issueWeknoraGrant = vi.fn(fixtureGrant)
  const { ctx, get, post, payload, entry } = await launch({
    issueWeknoraGrant, weknoraBaseUrl: 'https://new.example/api/v1',
  })
  bind(payload.domain)
  await ctx.plugin(Enterprise).await()
  const operator = issued(await get(entry))
  const session = issued(await post('login', payload, operator))
  expect(await (await get('/enterprise-auth/session', operator + '; ' + session)).json()).toMatchObject({
    weknora: { baseUrl: kbRoot, authorizationReady: false },
  })
  await expect(ctx.enterpriseWeknora.authorize({ ctx, session: {} }, new AbortController().signal)).rejects.toMatchObject({ status: 403 })
  expect(issueWeknoraGrant).not.toHaveBeenCalled()
})

it('a caller can cancel one authorization and leave other operations and its interactive session alive', async () => {
  const { ctx, get, post, payload, entry } = await launch({ issueWeknoraGrant: fixtureGrant })
  bind(payload.domain)
  const gate = ctx.plugin(Enterprise)
  await gate.await()
  const operator = issued(await get(entry))
  await post('login', payload, operator)
  const call = new AbortController()
  const stable = await ctx.enterpriseWeknora.authorize({ ctx, session: {} }, new AbortController().signal)
  const canceled = await ctx.enterpriseWeknora.authorize({ ctx, session: {} }, call.signal)
  call.abort()
  expect(canceled.signal.aborted).toBe(true)
  expect(stable.signal.aborted).toBe(false)
  await expect(ctx.enterpriseWeknora.authorize({ ctx, session: {} }, call.signal)).rejects.toThrow()
  await gate.dispose()
  expect(stable.signal.aborted).toBe(true)
  expect(ctx.get('enterpriseWeknora')).toBeUndefined()
})

const catalogUrl = 'https://plugins.example/market/catalog.json'
type DemoMarketIssuer = NonNullable<NonNullable<Parameters<typeof startDemoService>[0]>['issueMarketGrant']>
const marketGrant: DemoMarketIssuer = (identity, input) => ({
  audience: 'dsh-enterprise-market', catalogUrl: input.catalogUrl, enterpriseCode: identity.tenant.code,
  appCode: identity.appCode, userId: identity.user.id, expiresAt: Date.now() + 60_000, accessToken: 'market-' + identity.tenant.code,
})

it('binds overlapping market requests to the issuer, company and application authenticated in their own live sessions', async () => {
  const seenA = vi.fn(marketGrant)
  const seenB = vi.fn(marketGrant)
  const { ctx, get, post, payload, entry } = await launch({ issueMarketGrant: seenA, weknoraBaseUrl: kbRoot })
  const second = await startDemoService({ enterpriseCode: 'OTHER', issueMarketGrant: seenB })
  onTestFinished(() => second.close())
  vi.stubEnv('DSH_ENTERPRISE_ORIGINS', [payload.domain, second.origin].join(','))
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  await ctx.plugin(Enterprise).await()
  const api = ctx.enterpriseMarketIdentity
  expect(api.dedicatedProfile).toBe(false)
  expect(api.dedicatedIdentity).toBeUndefined()
  const requests = new Map<string, IncomingMessage>()
  const grants: AbortSignal[] = []
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/market-fixture',
    async handler(req, res) {
      const identity = api.forRequest(req)!
      const result = await api.authorize(req, catalogUrl, new AbortController().signal)
      expect(result.accessToken).toBe('market-' + identity.enterpriseCode)
      expect(result).toMatchObject({ origin: identity.origin, appCode: 'DSH', enterpriseCode: identity.enterpriseCode })
      grants.push(result.signal)
      requests.set(identity.enterpriseCode, req)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(identity))
    },
  }))
  const [opA, opB] = await Promise.all([get(entry).then(issued), get(entry).then(issued)])
  const [a, b] = await Promise.all([post('login', payload, opA), post('login', {
    ...payload, domain: second.origin, enterpriseCode: 'OTHER', password: second.password,
  }, opB)])
  const jarA = opA + '; ' + issued(a)
  const jarB = opB + '; ' + issued(b)
  expect(await (await get('/enterprise-auth/session', jarA)).json()).toMatchObject({
    weknora: { baseUrl: kbRoot, authorizationReady: false },
  })
  expect(await (await get('/enterprise-auth/session?enterpriseCode=DEMO', jarB)).json()).not.toHaveProperty('weknora')
  const [first, other] = await Promise.all([
    get('/market-fixture?enterpriseCode=OTHER', jarA), get('/market-fixture?enterpriseCode=DEMO', jarB),
  ])
  expect(await first.json()).toMatchObject({ origin: payload.domain, enterpriseCode: 'DEMO', appCode: 'DSH', dedicatedProfile: false })
  expect(await other.json()).toMatchObject({ origin: second.origin, enterpriseCode: 'OTHER', appCode: 'DSH', dedicatedProfile: false })
  for (const spy of [seenA, seenB]) expect(spy.mock.calls[0]?.[1]).toEqual({ audience: 'dsh-enterprise-market', catalogUrl })
  const reqA = requests.get('DEMO')!
  // Only the request admitted through the access gate is eligible, even with identical headers.
  expect(api.forRequest({ headers: reqA.headers } as IncomingMessage)).toBeUndefined()
  const signal = new AbortController().signal
  await expect(api.authorize(reqA, catalogUrl + '/other', signal)).rejects.toMatchObject({ status: 403 })
  expect(seenA).toHaveBeenCalledTimes(1)
  await post('logout', {}, jarA)
  expect(api.forRequest(reqA)).toBeUndefined()
  await expect(api.authorize(reqA, catalogUrl, signal)).rejects.toMatchObject({ status: 401 })
  expect(grants.filter(grant => grant.aborted)).toHaveLength(1)
  expect(api.forRequest(requests.get('OTHER')!)?.origin).toBe(second.origin)
  expect(seenA).toHaveBeenCalledTimes(1)
})

it('enforces a market-only profile binding on Web and command login even when the requested enterprise code matches', async () => {
  const { ctx, get, post, payload, entry } = await launch()
  const second = await startDemoService()
  onTestFinished(() => second.close())
  vi.stubEnv('DSH_ENTERPRISE_ORIGINS', [payload.domain, second.origin].join(','))
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  const pin = { origin: payload.domain, enterpriseCode: 'DEMO', appCode: 'DSH' }
  vi.stubEnv('DSH_ENTERPRISE_MARKET_BINDING', JSON.stringify({ ...pin, weknoraBaseUrl: kbRoot }))
  await ctx.plugin(Enterprise).await()
  expect(ctx.enterpriseMarketIdentity.dedicatedProfile).toBe(true)
  expect(ctx.enterpriseMarketIdentity.dedicatedIdentity).toEqual(pin)
  expect(ctx.get('enterpriseWeknora')).toBeUndefined()
  const op = issued(await get(entry))
  expect((await post('login', { ...payload, domain: second.origin, password: second.password }, op)).status).toBe(403)
  expect((await post('login', { ...payload, enterpriseCode: 'OTHER' }, op)).status).toBe(403)
  expect((await post('login', { ...payload, appCode: 'OTHER' }, op)).status).toBe(403)
  expect(await (await get('/enterprise-auth/session', op)).json()).not.toHaveProperty('weknora')
  const sessionCookie = issued(await post('login', payload, op))
  expect(await (await get('/enterprise-auth/session', op + '; ' + sessionCookie)).json()).toMatchObject({
    weknora: { baseUrl: kbRoot, authorizationReady: false },
  })
  vi.stubEnv('DSH_ENTERPRISE_SERVICE_ORIGIN', second.origin)
  vi.stubEnv('DSH_ENTERPRISE_ACCESS_TOKEN', await second.cliToken())
  const { verifyEnterpriseCommandSession } = await import('../src/provider.ts')
  await expect(verifyEnterpriseCommandSession()).rejects.toMatchObject({ status: 403 })
})

it('rejects a short market grant with a different target, tenant, app, subject or invalid lifetime', async () => {
  let changes: object = {}
  const demo = await startDemoService({
    issueMarketGrant: async (identity, input) => ({ ...await marketGrant(identity, input), ...changes }),
  })
  onTestFinished(() => { vi.unstubAllEnvs(); return demo.close() })
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  const { createEnterpriseProvider } = await import('../src/provider.ts')
  const provider = createEnterpriseProvider(demo.origin)
  const login = await provider.authenticate({ domain: demo.origin, enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: demo.password })
  const exchange = () => provider.exchangeMarket(login.origin, login.identity, login.credential!, catalogUrl, new AbortController().signal)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => { clock.mockRestore() })
  changes = { expiresAt: now + 300_350 }
  expect((await exchange()).expiresAt).toBe(now + 300_000)
  changes = { expiresAt: now + 301_001 }
  await expect(exchange()).rejects.toMatchObject({ status: 502 })
  for (changes of [{ audience: 'other' }, { catalogUrl: catalogUrl + '/private' }, { userId: 'other' },
    { enterpriseCode: 'other' }, { appCode: 'other' }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 400000 },
    { accessToken: login.credential }]) {
    await expect(exchange()).rejects.toMatchObject({ status: 502 })
  }
})

it('derives two companies from accounts at one issuer and refuses the other company’s credentials', async () => {
  const accounts = [
    { enterpriseCode: 'DEMO', account: 'demo', password: 'fixture-a' },
    { enterpriseCode: 'OTHER', account: 'second', password: 'fixture-b' },
  ]
  const { ctx, post, get, payload, entry } = await launch({ accounts, issueMarketGrant: marketGrant })
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  await ctx.plugin(Enterprise).await()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/market-fixture',
    async handler(req, res) {
      const identity = await ctx.enterpriseMarketIdentity.authorize(req, catalogUrl, new AbortController().signal)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ company: identity.enterpriseCode }))
    },
  }))
  const op = issued(await get(entry))
  expect((await post('login', { ...payload, ...accounts[0], enterpriseCode: 'OTHER' }, op)).status).toBe(401)
  for (const account of accounts) {
    const jar = op + '; ' + issued(await post('login', { ...payload, ...account }, op))
    expect(await (await get('/market-fixture?enterpriseCode=ignored', jar)).json()).toEqual({ company: account.enterpriseCode })
  }
})

it('gives two employees separate homes and exchanges only their verified grants across sign-in, logout and restart', async () => {
  const accounts = [
    { enterpriseCode: 'DEMO', account: 'alice', password: 'alpha' },
    { enterpriseCode: 'DEMO', account: 'bob', password: 'bravo' },
  ] as const
  const [alice, bob] = accounts
  let override: object = {}
  const first = await launch({ accounts: [...accounts], weknoraBaseUrl: kbRoot,
    issueWeknoraGrant: (identity, target) => ({
      audience: 'weknora', baseUrl: target.baseUrl, enterpriseCode: identity.tenant.code, appCode: identity.appCode,
      userId: identity.user.id, expiresAt: Date.now() + 120_000, accessToken: 'wk-' + identity.user.id, ...override,
    }),
  })
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  const gate = first.ctx.plugin(Enterprise)
  await gate.await()
  const second = await launch(undefined, first.demo)
  await second.ctx.plugin(Enterprise).await()
  const op1 = issued(await first.get(first.entry))
  const op2 = issued(await second.get(second.entry))
  const login = (host: typeof first, op: string, employee: typeof accounts[number]) =>
    host.post('login', { ...host.payload, ...employee }, op)
  const [auth1, auth2] = await Promise.all([login(first, op1, alice), login(second, op2, bob)])
  const jar1 = op1 + '; ' + issued(auth1)
  const jar2 = op2 + '; ' + issued(auth2)
  const grant = (host: typeof first) => host.ctx.enterpriseWeknora.authorize({ ctx: host.ctx, session: {} }, AbortSignal.timeout(5000))
  for (const [host, jar] of [[first, jar1], [second, jar2]] as const) {
    expect(await (await host.get('/enterprise-auth/session', jar)).json()).toMatchObject({
      weknora: { authorizationReady: true, baseUrl: kbRoot },
    })
  }
  const [g1, g2] = await Promise.all([grant(first), grant(second)])
  expect(g1.accessToken).toBe('wk-alice-user')
  expect(g2.accessToken).toBe('wk-bob-user')
  expect((await login(first, op1, bob)).status).toBe(403)
  for (override of [{ userId: 'bob-user' }, { baseUrl: 'https://other.example/api/v1' }, { enterpriseCode: 'OTHER' }]) {
    await expect(grant(first)).rejects.toMatchObject({ status: 502 })
  }
  override = {}
  await first.post('logout', {}, jar1)
  expect(g1.signal.aborted).toBe(true)
  expect(g2.signal.aborted).toBe(false)
  await expect(grant(first)).rejects.toMatchObject({ status: 401 })
  expect((await login(first, op1, bob)).status).toBe(403)
  vi.stubEnv('DSH_HOME', first.dir)
  await gate.dispose()
  const restored = first.ctx.plugin(Enterprise)
  await restored.await()
  expect((await login(first, op1, bob)).status).toBe(403)
  expect((await login(first, op1, alice)).status).toBe(200)
  expect((await grant(first)).accessToken).toBe('wk-alice-user')
  expect((await first.get('/product', jar1)).status).toBe(401)
  const { createEnterpriseProvider } = await import('../src/provider.ts')
  const command = createEnterpriseProvider(first.demo.origin)
  const employeeToken = async (employee: typeof accounts[number]) => {
    const response = await fetch(first.demo.origin + '/api/enterprise/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...employee, appCode: 'DSH' }),
    })
    const data = await response.json() as { accessToken: string }
    return data.accessToken
  }
  await expect(command.verifyAccessToken(await employeeToken(bob))).rejects.toMatchObject({ status: 403 })
  expect(await command.verifyAccessToken(await employeeToken(alice))).toMatchObject({ user: { id: 'alice-user' } })
  await restored.dispose()
  bind(first.demo.origin, 'bob-user')
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', '')
  await first.ctx.plugin(Enterprise).await()
  expect((await login(first, op1, bob)).status).toBe(403)
})

it('permits one of two concurrent employee claims on a fresh shared home and pins the deployment target', async () => {
  const employees = [
    { enterpriseCode: 'DEMO', account: 'alice', password: 'alpha' },
    { enterpriseCode: 'DEMO', account: 'bob', password: 'bravo' },
  ] as const
  const host = await launch({ accounts: [...employees], weknoraBaseUrl: 'https://elsewhere.example/api/v1' })
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  vi.stubEnv('DSH_ENTERPRISE_MARKET_BINDING', JSON.stringify({
    origin: host.demo.origin, enterpriseCode: 'DEMO', appCode: 'DSH', weknoraBaseUrl: kbRoot,
  }))
  await host.ctx.plugin(Enterprise).await()
  const other = await launch(undefined, host.demo)
  vi.stubEnv('DSH_HOME', host.dir)
  await other.ctx.plugin(Enterprise).await()
  const hosts = [host, other] as const
  const results = await Promise.all(employees.map(async (employee, index) => {
    const h = hosts[index]!
    const op = issued(await h.get(h.entry))
    const response = await h.post('login', { ...h.payload, ...employee }, op)
    if (response.ok) {
      const session: unknown = await (await h.get('/enterprise-auth/session', op + '; ' + issued(response))).json()
      expect(session).toMatchObject({ weknora: { baseUrl: kbRoot, authorizationReady: false } })
      const exchange = h.ctx.enterpriseWeknora.authorize({ ctx: h.ctx, session: {} }, AbortSignal.timeout(1000))
      await expect(exchange).rejects.toMatchObject({ status: 403 })
    }
    return response.status
  }))
  expect(results.sort()).toEqual([200, 403])
})

interface CredentialResolver {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

function resolveStoredCredential(ctx: { get(name: never): unknown }, ref: string) {
  const credentials = ctx.get('credentials' as never) as CredentialResolver
  return credentials.resolve(ref)
}

it('auto-fills model gateway baseUrl, personal API key and model names on employee login and clears key on logout', async () => {
  const revoked: string[] = []
  const host = await launch({
    issueGatewaySession: identity => ({
      enabled: true,
      provider: 'enterprise-gateway',
      displayName: '示例企业 模型网关',
      protocol: 'openai-completions',
      baseUrl: 'https://gw.example/gateway/v1',
      apiKey: 'dshgw_personal_key_0123456789abcdefghijklmnopqrstuvwxyz',
      defaultModel: 'deepseek-chat',
      department: '开发部',
      models: [
        { id: 'deepseek-chat', name: 'deepseek-chat' },
        { id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
      ],
      expiresAt: identity.expiresAt,
    }),
    onGatewayRevoke: (identity) => {
      revoked.push(identity.user.id)
      return { revoked: true }
    },
  })
  const mutations: Array<{ ns: string; ops: unknown }> = []
  const updates: Array<{ ns: string; patch: unknown }> = []
  host.ctx.provide('settings' as never, {
    async mutate(ns: string, ops: unknown) { mutations.push({ ns, ops }) },
    async update(ns: string, patch: unknown) { updates.push({ ns, patch }) },
  } as never)

  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  await host.ctx.plugin(Enterprise).await()
  const op = issued(await host.get(host.entry))
  const loginRes = await host.post('login', host.payload, op)
  expect(loginRes.status).toBe(200)
  const loginJson = await loginRes.json() as Record<string, unknown>
  expect(loginJson.gateway).toEqual({
    provider: 'enterprise-gateway',
    displayName: '示例企业 模型网关',
    protocol: 'openai-completions',
    baseUrl: 'https://gw.example/gateway/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    department: '开发部',
  })
  // Secret apiKey must NEVER leak in the login or session HTTP response
  expect(JSON.stringify(loginJson)).not.toContain('dshgw_personal_key_')

  // Personal key written to the real LocalCredentialProvider (.credentials.yaml)
  const resolvedKey = await resolveStoredCredential(host.ctx, 'DSH_ENTERPRISE_GATEWAY_API_KEY')
  expect(resolvedKey?.value).toBe('dshgw_personal_key_0123456789abcdefghijklmnopqrstuvwxyz')
  // Provider route (baseURL, apiKeyEnv, models) written to llm-pi-ai
  expect(mutations).toEqual([{
    ns: 'llm-pi-ai',
    ops: [{
      op: 'set',
      path: ['providers', 'enterprise-gateway'],
      value: {
        displayName: '示例企业 模型网关',
        apiKeyEnv: 'DSH_ENTERPRISE_GATEWAY_API_KEY',
        api: 'openai-completions',
        baseURL: 'https://gw.example/gateway/v1',
        models: [
          { id: 'deepseek-chat', name: 'deepseek-chat', input: ['text'] },
          { id: 'deepseek-reasoner', name: 'deepseek-reasoner', input: ['text'] },
        ],
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsUsageInStreaming: true,
        },
      },
    }],
  }])
  // Default model + onboarding dismissal updated
  expect(updates).toEqual([
    { ns: 'agent-default-model', patch: { provider: 'enterprise-gateway', model: 'deepseek-chat' } },
    { ns: 'ui-settings-models', patch: { credentialOnboarding: false } },
  ])

  // Logout clears stored key and revokes session key upstream
  const jar = op + '; ' + issued(loginRes)
  const sessionRes = await (await host.get('/enterprise-auth/session', jar)).json() as Record<string, unknown>
  expect(sessionRes.gateway).toEqual(loginJson.gateway)
  expect((await host.post('logout', {}, jar)).status).toBe(200)
  const afterLogout = await resolveStoredCredential(host.ctx, 'DSH_ENTERPRISE_GATEWAY_API_KEY')
  expect(afterLogout).toBeUndefined()
  await vi.waitFor(() => { expect(revoked).toEqual(['demo-user']) })
})

it('does not write personal gateway credentials into a shared non-bound profile', async () => {
  const host = await launch({
    issueGatewaySession: () => ({
      enabled: true,
      baseUrl: 'https://gw.example/gateway/v1',
      apiKey: 'dshgw_shared_should_not_be_written_1234567890',
      models: [{ id: 'deepseek-chat', name: 'deepseek-chat' }],
    }),
  })
  host.ctx.provide('settings' as never, {
    async mutate() {},
    async update() {},
  } as never)

  await host.ctx.plugin(Enterprise).await()
  const op = issued(await host.get(host.entry))
  const loginRes = await host.post('login', host.payload, op)
  expect(loginRes.status).toBe(200)
  const resolvedKey = await resolveStoredCredential(host.ctx, 'DSH_ENTERPRISE_GATEWAY_API_KEY')
  expect(resolvedKey).toBeUndefined()
  const resumeRes = await host.post('resume', {}, op)
  expect(resumeRes.status).toBe(200)
  expect(await resumeRes.json()).toEqual({ authenticated: false })
})

it('persists bound employee login across Host restarts, resumes via /enterprise-auth/resume, and clears on logout', async () => {
  const host1 = await launch()
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  await host1.ctx.plugin(Enterprise).await()
  const op1 = issued(await host1.get(host1.entry))
  const loginRes = await host1.post('login', host1.payload, op1)
  expect(loginRes.status).toBe(200)
  expect((await host1.get('/product', op1 + '; ' + issued(loginRes))).status).toBe(200)

  // Simulate quitting Desktop: dispose the first Host completely, then launch a fresh Host on the same DSH_HOME
  await host1.ctx.fiber.dispose()

  const ctx2 = new Context()
  onTestFinished(async () => { await ctx2.fiber.dispose() })
  ctx2.provide('webAccessGateRequired', true)
  await ctx2.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
  await ctx2.plugin(Connection).await()
  await ctx2.plugin(LocalCredentials, { path: join(host1.dir, 'test.yaml'), watch: false }).await()
  await ctx2.plugin(Token, { cookieMaxAgeDays: 30 }).await()
  ctx2.effect(() => ctx2.webServer.register({
    kind: 'exact', path: '/product', auth: 'anonymous',
    resource: async () => new Response('product-after-resume'),
  }))
  await ctx2.plugin(Enterprise).await()
  const origin2 = ctx2.webServer.getOrigin()
  const entries2: WebEntryUrl[] = []
  ctx2.emit(ctx2.webServer, 'webserver/entry-url', origin2, entries2)
  const get2 = (path: string, cookie = '') => fetch(new URL(path, origin2), { headers: { cookie }, redirect: 'manual' })
  const post2 = (endpoint: string, body: object, cookie: string) => fetch(new URL('/enterprise-auth/' + endpoint, origin2), {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual',
  })

  const op2 = issued(await get2(entries2[0]!.url))
  // Without resume, protected routes still fail closed
  expect((await get2('/product', op2)).status).toBe(401)
  // Silent resume succeeds with operator cookie alone and issues a fresh Host session cookie
  const resumeRes = await post2('resume', {}, op2)
  expect(resumeRes.status).toBe(200)
  const resumedSession = issued(resumeRes)
  expect(await resumeRes.json()).toMatchObject({ authenticated: true, tenant: { code: 'DEMO' }, appCode: 'DSH', user: { id: 'demo-user' } })
  const jar2 = op2 + '; ' + resumedSession
  expect(await (await get2('/product', jar2)).text()).toBe('product-after-resume')

  // Explicit logout revokes both local persisted session and server session
  expect((await post2('logout', {}, jar2)).status).toBe(200)
  const resumeAfterLogout = await post2('resume', {}, op2)
  expect(resumeAfterLogout.status).toBe(200)
  expect(resumeAfterLogout.headers.getSetCookie()).toEqual([])
  expect(await resumeAfterLogout.json()).toEqual({ authenticated: false })
})
