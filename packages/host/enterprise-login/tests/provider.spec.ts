import { afterEach, expect, it, vi } from 'vitest'
import { createEnterpriseProvider, enterpriseOrigin } from '../src/provider.ts'
import { startDemoService } from './demo-service.mjs'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('accepts bare HTTPS domains and exact deployment origins', async () => {
  expect(enterpriseOrigin(' Auth.Example.com:443/ ')).toBe('https://auth.example.com')
  expect(enterpriseOrigin('http://127.0.0.1:19191')).toBe('http://127.0.0.1:19191')
  for (const origin of ['https://', 'http://example.com', 'https://a/b', 'https://user@a', 'https://a?#', 'ftp://example.com']) {
    expect(() => enterpriseOrigin(origin)).toThrow()
  }
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  await expect(createEnterpriseProvider('').resolve({})).rejects.toMatchObject({ status: 503 })
  const configured = createEnterpriseProvider('a.example,b.example')
  expect(configured.defaultOrigin).toBe('https://a.example')
  await expect(configured.resolve({ domain: 'b.example:8080', enterpriseCode: 'X' })).rejects.toMatchObject({ status: 403 })
  expect(fetcher).not.toHaveBeenCalled()
})

it('validates enterprise, application, identity and expiry before creating a local session', async () => {
  const body = { domain: 'example.com', enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: ' fixture ' }
  const expiry = Date.now() + 100_000
  const valid = { tenant: { code: 'DEMO', name: 'Demo' }, appCode: 'DSH', user: { id: 'demo', name: 'Demo' }, expiresAt: expiry }
  const fetcher = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', fetcher)
  const provider = createEnterpriseProvider('example.com')
  for (const response of [{ ...valid, tenant: {} }, { ...valid, appCode: 'OTHER' }, { ...valid, user: {} }, { ...valid, expiresAt: 'never' }]) {
    fetcher.mockResolvedValueOnce(Response.json(response))
    await expect(provider.login(body)).rejects.toMatchObject({ status: 502 })
  }
  fetcher.mockResolvedValueOnce(Response.json({ ...valid, expiresAt: 1 }))
  await expect(provider.login(body)).rejects.toMatchObject({ status: 401 })
  fetcher.mockResolvedValueOnce(Response.json({ ...valid, accessToken: 'private' }))
  expect(await provider.login(body)).toEqual(valid)
  const [url, options] = fetcher.mock.lastCall!
  expect(url).toEqual(new URL('https://example.com/api/enterprise/login'))
  if (!options || typeof options.body !== 'string') throw new Error('Expected a JSON request')
  expect(options.redirect).toBe('error')
  expect(JSON.parse(options.body)).toEqual({ enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: ' fixture ' })
})

it('checks CLI bearer tokens against the same deployment', async () => {
  const demo = await startDemoService()
  try {
    const provider = createEnterpriseProvider(demo.origin)
    await expect(provider.verifyAccessToken(undefined)).rejects.toMatchObject({ status: 401 })
    await expect(provider.verifyAccessToken('invalid')).rejects.toMatchObject({ status: 401 })
    const res = await fetch(new URL('/api/enterprise/login', demo.origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: demo.password }),
    })
    const { accessToken } = await res.json() as { accessToken: string }
    expect(await provider.verifyAccessToken(accessToken)).toMatchObject({ tenant: { code: 'DEMO' }, user: { id: 'demo-user' } })
  } finally { await demo.close() }
})

it('requires an audience URL and a usable login credential when the enterprise catalog is enabled', async () => {
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', '')
  expect(() => createEnterpriseProvider('auth.example')).toThrow('DSH_ENTERPRISE_MARKET_URL')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', 'https://market.example/catalog.json')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    tenant: { code: 'DEMO', name: 'Demo' }, appCode: 'DSH', user: { id: 'user', name: 'User' }, expiresAt: Date.now() + 60_000,
  })))
  const fields = { enterpriseCode: 'DEMO', appCode: 'DSH', account: 'user', password: 'fixture' }
  await expect(createEnterpriseProvider('auth.example').authenticate(fields)).rejects.toMatchObject({ status: 502 })
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', '')
  expect((await createEnterpriseProvider('auth.example').authenticate(fields)).credential).toBeUndefined()
})
