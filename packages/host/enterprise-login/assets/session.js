// This script runs in an authenticated Web document. The Host owns expiry and revocation.
const enterprisePage = document.querySelector('link[rel="dsh-enterprise-session"]').href
let expiryTimer
async function refreshEnterpriseSession() {
  try {
    const response = await fetch(new URL('session', enterprisePage), { cache: 'no-store' })
    if (!response.ok) return
    const session = await response.json()
    clearTimeout(expiryTimer)
    if (!session.authenticated || session.expiresAt <= Date.now()) {
      window.location.replace(enterprisePage)
    } else {
      expiryTimer = setTimeout(refreshEnterpriseSession, session.expiresAt - Date.now() + 100)
    }
  } catch { /* Retry when connectivity or page visibility changes. */ }
}
window.addEventListener('pageshow', refreshEnterpriseSession)
window.addEventListener('online', refreshEnterpriseSession)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refreshEnterpriseSession()
})
if (typeof BroadcastChannel !== 'undefined') {
  const enterpriseEvents = new BroadcastChannel('dsh-enterprise-session')
  enterpriseEvents.onmessage = () => { void refreshEnterpriseSession() }
}
