import { afterEach, expect, it, vi } from 'vitest'
import { createEnterpriseProvider, verifyEnterpriseCommandSession } from '../src/provider.ts'

const binding = {
  origin: 'https://id.example', enterpriseCode: 'mine', appCode: 'studio',
  userId: 'user-A', baseUrl: 'https://kb.example/knowledge/api/v1',
}
const setup = (overrides: object = {}) => createEnterpriseProvider('id.example,other.example', JSON.stringify({ ...binding, ...overrides }))
const body = { enterpriseCode: 'mine', appCode: 'studio', account: 'demo', password: 'fixture' }
const identity = () => ({
  user: { id: 'user-A', name: 'Demo' }, tenant: { code: 'mine', name: 'Mine' }, appCode: 'studio', expiresAt: Date.now() + 600_000,
})
const grant = () => ({
  enterpriseCode: binding.enterpriseCode, appCode: binding.appCode, userId: binding.userId, baseUrl: binding.baseUrl,
  audience: 'weknora', accessToken: 'fixture-wk', expiresAt: Date.now() + 30_000,
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('invalid dedicated profile configuration cannot downgrade into an unrestricted login', () => {
  for (const value of ['', 'null', '{}', '{', JSON.stringify({ ...binding, origin: '' })]) {
    expect(() => createEnterpriseProvider('id.example', value)).toThrow()
  }
  expect(() => setup({ origin: 'https://not-in-origins.example' })).toThrow()
  for (const baseUrl of ['http://remote/api/v1', 'https://test/a', 'https://u@kb/api/v1', 'https://kb/api/v1?', 'file:///tmp/api/v1']) {
    expect(() => setup({ baseUrl })).toThrow()
  }
  expect(createEnterpriseProvider('', JSON.stringify(binding)).defaultOrigin).toBe(binding.origin)
  expect(setup({ baseUrl: 'http://127.0.0.1:12345/api/v1' }).bound).toBe(true)
})

it('pins the destination before transmitting credentials and checks the exact returned identity and private token', async () => {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  const provider = setup()
  for (const changed of [{ domain: 'other.example' }, { enterpriseCode: 'other' }, { appCode: 'other' }]) {
    await expect(provider.authenticate({ ...body, ...changed })).rejects.toMatchObject({ status: 403 })
    await expect(provider.resolve({ ...body, ...changed })).rejects.toMatchObject({ status: 403 })
  }
  expect(request).not.toHaveBeenCalled()
  for (const response of [identity(), { ...identity(), accessToken: '\r\n' }, { ...identity(), user: { id: 'user-B', name: 'Other' } },
    { ...identity(), accessToken: 'valid', user: { id: ' user-A ', name: 'Other' } }]) {
    request.mockResolvedValueOnce(Response.json(response))
    await expect(provider.authenticate(body)).rejects.toThrow()
  }
  const verified = identity()
  request.mockResolvedValueOnce(Response.json({ ...verified, accessToken: 'idp-private' }))
  expect(await provider.login(body)).toEqual(verified)
})

it('non-interactive enterprise command verification enforces the dedicated user and destination', async () => {
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_BINDING', JSON.stringify(binding))
  vi.stubEnv('DSH_ENTERPRISE_ORIGINS', 'id.example,other.example')
  vi.stubEnv('DSH_ENTERPRISE_ACCESS_TOKEN', 'fixture-cli')
  vi.stubEnv('DSH_ENTERPRISE_SERVICE_ORIGIN', 'https://other.example')
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  await expect(verifyEnterpriseCommandSession()).rejects.toMatchObject({ status: 403 })
  expect(request).not.toHaveBeenCalled()
  vi.stubEnv('DSH_ENTERPRISE_SERVICE_ORIGIN', binding.origin)
  for (const mismatch of [{ user: { id: 'other', name: 'Other' } }, { appCode: 'other' }, { tenant: { code: 'other', name: 'Other' } }]) {
    request.mockResolvedValueOnce(Response.json({ ...identity(), ...mismatch }))
    await expect(verifyEnterpriseCommandSession()).rejects.toMatchObject({ status: 403 })
  }
  const valid = identity()
  request.mockResolvedValueOnce(Response.json(valid))
  expect(await verifyEnterpriseCommandSession()).toEqual(valid)
})

it('checks the grant target, audience, identity, expiry and bearer on each exchange', async () => {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  const provider = setup()
  const signal = new AbortController().signal
  for (const mismatch of [{ audience: 'elsewhere' }, { enterpriseCode: 'other' }, { appCode: 'other' }, { userId: 'other' },
    { baseUrl: 'https://kb.example/other/api/v1' }, { baseUrl: 'https://other.example/api/v1' }, { accessToken: 'fixture-idp' },
    { accessToken: 'bad\nsecret' }, { expiresAt: Date.now() - 1 }, { expiresAt: Date.now() + 310_000 }]) {
    request.mockResolvedValueOnce(Response.json({ ...grant(), ...mismatch }))
    await expect(provider.exchange('fixture-idp', signal)).rejects.toMatchObject({ status: 502 })
  }
  const valid = grant()
  request.mockResolvedValueOnce(Response.json(valid))
  expect(await provider.exchange('fixture-idp', signal)).toEqual({ accessToken: valid.accessToken, baseUrl: valid.baseUrl, expiresAt: valid.expiresAt })
  for (const [url, init] of request.mock.calls) {
    expect(url).toEqual(new URL('https://id.example/api/enterprise/weknora/session'))
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer fixture-idp' } })
    expect(init?.body).toBe(JSON.stringify({ audience: 'weknora', baseUrl: binding.baseUrl }))
  }
})

it('pins public HTTP market grants to the exact catalog explicitly approved by the deployment', async () => {
  const catalogUrl = 'http://market.example.test:8094/catalog.json'
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', catalogUrl)
  vi.stubEnv('DSH_ENTERPRISE_MARKET_ALLOW_HTTP', '')
  expect(() => createEnterpriseProvider(binding.origin)).toThrow()
  vi.stubEnv('DSH_ENTERPRISE_MARKET_ALLOW_HTTP', 'true')
  const provider = createEnterpriseProvider(binding.origin)
  const verified = identity()
  const ticket = { ...verified, enterpriseCode: verified.tenant.code, userId: verified.user.id, audience: 'dsh-enterprise-market',
    catalogUrl, accessToken: 'market-ticket', expiresAt: Date.now() + 60_000 }
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(ticket))
  vi.stubGlobal('fetch', request)
  const exchange = (target: string) => provider.exchangeMarket(binding.origin, verified, 'idp-session', target, new AbortController().signal)
  await expect(exchange(catalogUrl + '/other')).rejects.toMatchObject({ status: 403 })
  expect(request).not.toHaveBeenCalled()
  await expect(exchange(catalogUrl)).resolves.toEqual({ accessToken: ticket.accessToken, expiresAt: ticket.expiresAt })
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' })
})

it('rejects unsupported profile modes and inconsistent company and employee targets', () => {
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'shared')
  expect(() => setup()).toThrow('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE')
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', 'https://catalog.example/registry')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_BINDING', JSON.stringify({ ...binding, weknoraBaseUrl: 'https://other.example/api/v1' }))
  expect(() => setup()).toThrow('WeKnora API 地址')
})
