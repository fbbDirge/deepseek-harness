'use strict'

const byId = id => document.getElementById(id)
const connection = byId('connection')
const credentials = byId('credentials')
const company = byId('enterprise-code')
const domain = byId('domain')
const app = byId('app-code')
const account = byId('account')
const password = byId('password')
const storageKey = 'dsh.enterprise.connection.v1'
let saved = readConnection()
let defaultOrigin = ''
let loginPath = ''
let employeeConnection
let activeResolution
let resolved
let step = 'connection'
let initialized = false
let submitting = false

function readConnection() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey))
    if (data && ['domain', 'enterpriseCode', 'appCode'].every(key => typeof data[key] === 'string')) {
      return { domain: data.domain, enterpriseCode: data.enterpriseCode, appCode: data.appCode }
    }
  } catch { /* Storage can be unavailable in a private window. */ }
  return null
}

function persist(value) {
  saved = value
  try {
    if (value) localStorage.setItem(storageKey, JSON.stringify(value))
    else localStorage.removeItem(storageKey)
  } catch { /* The current window can still sign in. */ }
}

function notice(message = '') {
  byId('notice').textContent = message
  byId('notice').hidden = !message
}

function setStep(next, focus = true) {
  step = next
  connection.hidden = next !== 'connection'
  credentials.hidden = next !== 'credentials'
  byId('signed-in').hidden = next !== 'signed-in'
  const title = next === 'connection' ? '平台与应用' : '企业账号登录'
  byId('page-title').textContent = title
  document.title = title + ' · DSH'
  byId('panel-title').textContent = next === 'connection' ? '企业连接' : next === 'credentials' ? '账号登录' : '当前会话'
  notice()
  updateControls()
  if (focus) (next === 'credentials' ? account : byId('page-title')).focus()
}

function formValues() {
  return {
    domain: domain.value.trim() || defaultOrigin,
    enterpriseCode: company.value.trim(),
    appCode: app.value.trim(),
  }
}

function normalizedOrigin(value) {
  if (!value || /[\s\\?#]/.test(value)) return ''
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/') return ''
    return url.origin
  } catch { return '' }
}

function updateControls() {
  const fields = formValues()
  const original = saved ?? { domain: defaultOrigin, enterpriseCode: '', appCode: '' }
  byId('resolve').disabled = !initialized || !fields.enterpriseCode || Boolean(activeResolution)
  byId('resolve').textContent = activeResolution ? '解析中…' : '解析'
  byId('continue').disabled = !resolved || Boolean(activeResolution)
  byId('cancel').disabled = !initialized || Object.keys(fields).every(key => original[key] === fields[key])
  byId('clear').hidden = step !== 'connection' || !saved
  byId('back').disabled = submitting
  byId('login').disabled = submitting
  byId('login').textContent = submitting ? '登录中…' : '登录 DSH'
  byId('logout').disabled = submitting
  const origin = normalizedOrigin(fields.domain)
  byId('endpoint-preview').textContent = origin && loginPath
    ? '登录请求地址：' + new URL(loginPath, origin).href
    : '填写服务域名后，DSH 会自动补全登录接口路径。'
}

function showTenant(identity, signedIn = false, origin = '') {
  const identified = Boolean(identity?.tenant?.code && identity.tenant.name)
  byId('tenant-name').textContent = identified ? identity.tenant.name : '尚未选择企业'
  byId('tenant-code').textContent = '企业编码 ' + (identified ? identity.tenant.code : '—')
  byId('tenant-status').textContent = signedIn ? '已登录' : identified ? '已解析' : '待解析'
  byId('tenant-status').toggleAttribute('data-verified', identified || signedIn)
  byId('tenant-details').hidden = !identified
  byId('tenant-origin').parentElement.hidden = !origin
  byId('tenant-origin').textContent = origin
  byId('tenant-app').textContent = identity?.appCode || '—'
}

async function api(path, data, signal) {
  const response = await fetch('./' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: data === undefined ? undefined : { 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
  }).catch(error => {
    if (signal?.aborted) throw error
    throw new Error('无法连接 DSH，请检查连接后重试。')
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw new Error(result?.message || '请求失败，请稍后重试。')
  return result
}

function invalidate() {
  activeResolution?.abort()
  activeResolution = undefined
  resolved = undefined
  notice()
  showTenant()
  updateControls()
}

function restore() {
  company.value = saved?.enterpriseCode ?? ''
  domain.value = saved?.domain ?? ''
  app.value = saved?.appCode ?? ''
  invalidate()
}

async function resolveConnection() {
  const fields = formValues()
  const origin = normalizedOrigin(fields.domain)
  if (!origin) {
    byId('advanced').open = true
    notice('请输入服务域名，例如 auth.example.com。')
    domain.focus()
    return false
  }
  invalidate()
  const request = new AbortController()
  activeResolution = request
  updateControls()
  try {
    const info = await api('resolve', { ...fields, domain: origin }, request.signal)
    if (request.signal.aborted) return false
    if (!info?.tenant?.code || !info.tenant.name || !info.appCode) throw new Error('企业服务返回了不完整的配置。')
    resolved = { domain: origin, enterpriseCode: info.tenant.code, appCode: info.appCode }
    showTenant(info, false, origin)
    return true
  } catch (error) {
    if (!request.signal.aborted) notice(error.message)
    return false
  } finally {
    if (activeResolution === request) activeResolution = undefined
    updateControls()
  }
}

function employeeSignIn() {
  if (!employeeConnection) return false
  const { origin, enterpriseCode, appCode } = employeeConnection
  resolved = { domain: origin, enterpriseCode, appCode }
  byId('back').hidden = true
  setStep('credentials')
  showTenant({ tenant: { code: enterpriseCode, name: enterpriseCode }, appCode }, false, origin)
  return true
}

function goToLogin() {
  if (!resolved) return
  persist({ ...resolved })
  company.value = resolved.enterpriseCode
  domain.value = resolved.domain
  app.value = resolved.appCode
  password.value = ''
  setStep('credentials')
}

connection.addEventListener('input', invalidate)
connection.addEventListener('submit', event => {
  event.preventDefault()
  if (!byId('resolve').disabled) void resolveConnection()
})
byId('continue').addEventListener('click', goToLogin)
byId('back').addEventListener('click', () => {
  password.value = ''
  setStep('connection')
})
byId('cancel').addEventListener('click', () => {
  restore()
  if (saved) void resolveConnection()
  company.focus()
})
byId('clear').addEventListener('click', () => {
  persist(null)
  account.value = ''
  password.value = ''
  restore()
  company.focus()
})
function broadcastSessionChange(event) {
  try {
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel('dsh-enterprise-session')
      channel.postMessage(event)
      channel.close()
    }
  } catch { /* Sandboxed browsers can deny cross-tab messaging. */ }
}

credentials.addEventListener('submit', async event => {
  event.preventDefault()
  if (!resolved || submitting) return
  submitting = true
  notice()
  updateControls()
  try {
    const result = await api('login', { ...resolved, account: account.value.trim(), password: password.value })
    if (result?.authenticated !== true) throw new Error('登录未成功，请重新登录。')
    broadcastSessionChange('login')
    password.value = ''
    location.replace('../')
  } catch (error) {
    password.value = ''
    notice(error.message)
    password.focus()
  } finally {
    submitting = false
    updateControls()
  }
})
byId('logout').addEventListener('click', async () => {
  if (submitting) return
  submitting = true
  updateControls()
  try {
    await api('logout', {})
    broadcastSessionChange('logout')
    account.value = ''
    password.value = ''
    if (employeeSignIn()) return
    restore()
    setStep('connection')
    if (saved) await resolveConnection()
  } catch (error) {
    notice(error.message)
  } finally {
    submitting = false
    updateControls()
  }
})

async function initialize() {
  const [config, session] = await Promise.allSettled([api('config'), api('session')])
  if (config.status === 'fulfilled') {
    defaultOrigin = typeof config.value?.defaultOrigin === 'string' ? config.value.defaultOrigin : ''
    loginPath = typeof config.value?.loginPath === 'string' ? config.value.loginPath : ''
    employeeConnection = config.value?.employeeConnection
  }
  initialized = true
  if (session.status === 'fulfilled' && session.value?.authenticated) {
    setStep('signed-in', false)
    showTenant(session.value, true)
    return
  }
  if (employeeSignIn()) return
  domain.placeholder = defaultOrigin || '例如 auth.example.com'
  byId('advanced').open = true
  restore()
  if (saved && await resolveConnection()) goToLogin()
  if (config.status === 'rejected') notice(config.reason.message)
}

void initialize()
