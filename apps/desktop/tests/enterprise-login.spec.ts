import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { openEnterpriseLogin } from '../src/enterprise-login.ts'

const desktop = vi.hoisted(() => ({
  handle: vi.fn<(scheme: string, route: (request: Request) => Promise<Response> | Response) => void>(),
  unhandle: vi.fn(), webRequest: vi.fn(),
  window: undefined as (EventEmitter & { webContents: EventEmitter }) | undefined,
}))
vi.mock('electron', () => ({
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
    constructor() { super(); desktop.window = this }
    setMenu() {}
    show() {}
    isDestroyed() { return false }
    destroy() { this.emit('closed') }
    async loadURL() {}
  },
  session: { fromPartition: () => ({ protocol: { handle: desktop.handle, unhandle: desktop.unhandle },
    webRequest: { onBeforeRequest: desktop.webRequest }, setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn() }) },
}))

const privateCookie = 'dsh-desktop-session=test'
const enterpriseCookie = 'dsh-enterprise-session-' + 'a'.repeat(43) + '=' + 'b'.repeat(43)
const authority = 'http://127.0.0.1:19191'
const navigate = (): void => {
  desktop.window!.webContents.emit('will-navigate', { url: 'dsh-app://enterprise/', preventDefault: vi.fn() })
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals() })

it('accepts only a verified Host session and never returns either cookie to Chromium', async () => {
  const expiresAt = Date.now() + 50_000
  const network = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'set-cookie': enterpriseCookie + '; HttpOnly; Path=/' } }))
    .mockResolvedValueOnce(Response.json({ authenticated: true, expiresAt }))
  vi.stubGlobal('fetch', network)
  const closed = vi.fn()
  const result = openEnterpriseLogin(authority, privateCookie, new AbortController().signal, closed, vi.fn())
  navigate()
  expect(network).not.toHaveBeenCalled()
  const route = desktop.handle.mock.calls[0]![1]
  expect((await route(new Request('dsh-app://enterprise/api/remote.mux'))).status).toBe(403)
  const login = new Request('dsh-app://enterprise/enterprise-auth/login', { method: 'POST',
    headers: { origin: 'dsh-app://enterprise', cookie: 'untrusted', 'content-type': 'application/json' }, body: '{}' })
  const response = await route(login)
  expect(response.headers.get('set-cookie')).toBeNull()
  const [url, init] = network.mock.calls[0]!
  expect(url).toEqual(new URL(authority + '/enterprise-auth/login'))
  expect(new Headers(init?.headers).get('cookie')).toBe(privateCookie)
  expect(new Headers(init?.headers).get('origin')).toBe(authority)
  navigate()
  await expect(result).resolves.toEqual({ cookie: privateCookie + '; ' + enterpriseCookie, expiresAt })
  expect(closed).not.toHaveBeenCalled()
  expect(desktop.unhandle).toHaveBeenCalledWith('dsh-app')
})

it('refuses a session the Host denies, even after a login response set a cookie', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('{}', { headers: { 'set-cookie': enterpriseCookie + '; HttpOnly' } }))
    .mockResolvedValueOnce(Response.json({ authenticated: false })))
  const result = openEnterpriseLogin(authority, privateCookie, new AbortController().signal, vi.fn(), vi.fn())
  await desktop.handle.mock.calls[0]![1](new Request('dsh-app://enterprise/enterprise-auth/login', { method: 'POST' }))
  navigate()
  await expect(result).rejects.toThrow('invalid or expired')
})

it('tears down the isolated login window and its protocol when the Host stops', async () => {
  const stop = new AbortController()
  const closed = vi.fn()
  const result = openEnterpriseLogin(authority, privateCookie, stop.signal, closed, vi.fn())
  stop.abort()
  await expect(result).rejects.toThrow('cancelled')
  expect(closed).not.toHaveBeenCalled()
  expect(desktop.unhandle).toHaveBeenCalledWith('dsh-app')
})
