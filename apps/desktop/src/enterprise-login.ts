/** An isolated login window exchanges the owned Host's enterprise session without exposing either cookie to Chromium. */
import { BrowserWindow, session } from 'electron'
import { SCHEME } from './ipc.ts'
import { forwardWebRequest } from './web-document.ts'

const PAGE = 'dsh-app://enterprise/enterprise-auth/'
const SESSION_COOKIE = /^dsh-enterprise-session-[A-Za-z0-9_-]{43}=[A-Za-z0-9_-]{43}$/u

/** The Host has verified both cookies and supplied the enterprise session deadline. */
export interface DesktopEnterpriseSession {
  cookie: string
  expiresAt: number
}

function isVerifiedSessionState(state: unknown): state is { authenticated: true; expiresAt: number } {
  return typeof state === 'object' && state !== null && 'authenticated' in state && state.authenticated === true
    && 'expiresAt' in state && typeof state.expiresAt === 'number' && Number.isSafeInteger(state.expiresAt)
    && state.expiresAt > Date.now()
}

/**
 * Attempt to resume a previously persisted bound enterprise session silently before showing the login window.
 * @param host - URL announced on private parent IPC.
 * @param desktopCookie - current Host's private operator cookie.
 * @param signal - cancelled on Host failure, replacement or application shutdown.
 * @returns Verified Desktop and enterprise cookies when resume succeeds, or `undefined` to show the login UI.
 */
export async function tryResumeEnterpriseLogin(
  host: string, desktopCookie: string, signal: AbortSignal,
): Promise<DesktopEnterpriseSession | undefined> {
  signal.throwIfAborted()
  const target = new URL('/enterprise-auth/resume', host)
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        cookie: desktopCookie,
        'content-type': 'application/json',
        origin: target.origin,
        'sec-fetch-site': 'same-origin',
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    if (!response.ok) return undefined
    const enterpriseCookie = response.headers.getSetCookie().map(line => line.split(';', 1)[0] ?? '')
      .find(part => SESSION_COOKIE.test(part))
    const state: unknown = await response.json()
    if (enterpriseCookie === undefined || !isVerifiedSessionState(state)) return undefined
    return { cookie: desktopCookie + '; ' + enterpriseCookie, expiresAt: state.expiresAt }
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

/**
 * Clear the Host's active and persisted enterprise session before relaunching at login.
 * @param host - URL announced on private parent IPC.
 * @param cookie - combined Desktop and enterprise cookie pair.
 */
export async function signOutEnterpriseSession(host: string, cookie: string): Promise<void> {
  const target = new URL('/enterprise-auth/logout', host)
  try {
    await fetch(target, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        origin: target.origin,
        'sec-fetch-site': 'same-origin',
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    })
  } catch { /* Relaunching still clears shell memory when the Host is already unavailable. */ }
}

/**
 * Confirm whether the Host still recognizes the current enterprise session after a forwarded 401 response.
 * @param host - URL announced on private parent IPC.
 * @param cookie - combined Desktop and enterprise cookie pair.
 * @returns `false` only when the Host explicitly reports the enterprise session as unauthenticated.
 */
export async function verifyEnterpriseSessionActive(host: string, cookie: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/enterprise-auth/session', host), {
      headers: { cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return true
    const state: unknown = await response.json()
    return typeof state !== 'object' || state === null || !('authenticated' in state) || state.authenticated !== false
  } catch {
    return true
  }
}

/**
 * Authenticate through the Host that Desktop started. Only the connection form shares persistent browser storage.
 * @param host - URL announced on private parent IPC.
 * @param desktopCookie - current Host's private operator cookie.
 * @param signal - cancelled on Host failure, replacement or application shutdown.
 * @param onClose - close the application when the user dismisses the login window.
 * @param onWindow - publish the visible login window for Dock and tray activation.
 * @returns both credentials, held in main-process memory until logout or expiry.
 */
export async function openEnterpriseLogin(host: string, desktopCookie: string, signal: AbortSignal,
  onClose: () => void, onWindow: (window: BrowserWindow | undefined) => void): Promise<DesktopEnterpriseSession> {
  signal.throwIfAborted()
  const storage = session.fromPartition('persist:dsh-enterprise-connection')
  const window = new BrowserWindow({ width: 560, height: 800, minWidth: 360, minHeight: 480,
    autoHideMenuBar: true, show: false, webPreferences: { session: storage, nodeIntegration: false,
      contextIsolation: true, sandbox: true, webSecurity: true, devTools: false, webviewTag: false } })
  const done = Promise.withResolvers<DesktopEnterpriseSession>()
  let enterpriseCookie: string | undefined
  let finishing = false
  let settled = false
  const abort = (): void => { done.reject(new Error('Enterprise sign-in was cancelled')) }
  signal.addEventListener('abort', abort, { once: true })
  storage.setPermissionRequestHandler((_contents, _permission, reply) => { reply(false) })
  storage.setPermissionCheckHandler(() => false)
  storage.webRequest.onBeforeRequest((details, reply) => {
    reply({ cancel: !details.url.startsWith(PAGE) && details.url !== 'dsh-app://enterprise/' })
  })
  window.setMenu(null)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => {
    if (event.url !== 'dsh-app://enterprise/' && event.url !== PAGE) { event.preventDefault(); return }
    if (event.url !== 'dsh-app://enterprise/') return
    event.preventDefault()
    if (enterpriseCookie === undefined || finishing) return
    finishing = true
    const cookie = desktopCookie + '; ' + enterpriseCookie
    void (async () => {
      const response = await fetch(new URL('/enterprise-auth/session', host), { headers: { cookie },
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
      if (!response.ok) throw new Error('The Host could not verify the enterprise session')
      const state: unknown = await response.json()
      if (typeof state !== 'object' || state === null || !('authenticated' in state) || state.authenticated !== true
        || !('expiresAt' in state) || typeof state.expiresAt !== 'number' || !Number.isSafeInteger(state.expiresAt)
        || state.expiresAt <= Date.now()) throw new Error('The enterprise session is invalid or expired')
      done.resolve({ cookie, expiresAt: state.expiresAt })
    })().catch(done.reject)
  })
  window.once('closed', () => {
    if (!settled && !signal.aborted) onClose()
    abort()
  })
  window.webContents.once('render-process-gone', abort)
  storage.protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'enterprise' || !url.pathname.startsWith('/enterprise-auth/')) return new Response(null, { status: 403 })
    return forwardWebRequest(request, host, enterpriseCookie === undefined ? desktopCookie : desktopCookie + '; ' + enterpriseCookie, {
      rendererOrigin: 'dsh-app://enterprise',
      onResponse(response) {
        if (url.pathname !== '/enterprise-auth/login' || request.method !== 'POST' || !response.ok) return
        const value = response.headers.getSetCookie().map(line => line.split(';', 1)[0] ?? '')
          .find(part => SESSION_COOKIE.test(part))
        enterpriseCookie = value
      },
    })
  })
  try {
    onWindow(window)
    window.show()
    void window.loadURL(PAGE).catch(done.reject)
    return await done.promise
  } finally {
    settled = true
    onWindow(undefined)
    signal.removeEventListener('abort', abort)
    storage.protocol.unhandle(SCHEME)
    storage.webRequest.onBeforeRequest(null)
    if (!window.isDestroyed()) window.destroy()
  }
}
