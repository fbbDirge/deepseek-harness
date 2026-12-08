/** Local development identity service. Run this fixture explicitly in a separate terminal. */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

export async function startDemoService({
  password = randomBytes(12).toString('base64url'), port = 0, enterpriseCode = 'DEMO', weknoraBaseUrl,
  accounts = [{ enterpriseCode, account: 'demo', password }], issueWeknoraGrant, issueMarketGrant, issueGatewaySession, onGatewayRevoke,
} = {}) {
  if (!accounts.length) throw new Error('At least one demo enterprise account is required')
  const appCode = 'DSH'
  const sessions = new Map()
  const server = createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    if (req.method === 'GET' && req.url === '/api/enterprise/session') {
      const session = sessions.get(req.headers.authorization)
      if (!session || session.expiresAt <= Date.now()) return send(401, {})
      return send(200, session)
    }
    if (req.method === 'POST' && req.url === '/api/enterprise/logout') {
      sessions.delete(req.headers.authorization)
      return send(200, { ok: true })
    }
    const grantIssuer = req.url === '/api/enterprise/market/session' ? issueMarketGrant
      : req.url === '/api/enterprise/weknora/session' ? issueWeknoraGrant
      : req.url === '/api/enterprise/gateway/session' ? issueGatewaySession
      : req.url === '/api/enterprise/gateway/revoke' ? onGatewayRevoke : undefined
    const exchange = typeof grantIssuer === 'function'
    const identityForGrant = exchange ? sessions.get(req.headers.authorization) : undefined
    if (exchange && (!identityForGrant || identityForGrant.expiresAt <= Date.now())) return send(401, {})
    if (req.method !== 'POST' || (!exchange && !['/api/enterprise/resolve', '/api/enterprise/login'].includes(req.url))) return send(404, {})
    if (!req.headers['content-type']?.startsWith('application/json')) return send(415, {})
    let input
    try {
      let size = 0
      const parts = []
      for await (const chunk of req) {
        size += chunk.length
        if (size > 16384) return send(413, {})
        parts.push(chunk)
      }
      input = JSON.parse(Buffer.concat(parts).toString('utf8'))
    } catch { return send(400, {}) }
    if (exchange) {
      try { return send(200, await grantIssuer(identityForGrant, input)) }
      catch { return send(403, {}) }
    }
    const matches = accounts.filter(item => item.enterpriseCode === input?.enterpriseCode)
    if (!matches.length || (input.appCode && input.appCode !== appCode)) return send(404, {})
    const tenant = { code: input.enterpriseCode, name: '示例企业' }
    if (req.url === '/api/enterprise/resolve') return send(200, { tenant, appCode })
    const account = matches.find(item => item.account === input.account && item.password === input.password)
    if (input.appCode !== appCode || !account) return send(401, {})
    const user = { id: account.userId ?? account.account + '-user', name: account.name ?? '演示用户' }
    for (const [key, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(key)
    const accessToken = randomBytes(32).toString('base64url')
    const identity = { tenant, appCode, user, expiresAt: Date.now() + 60 * 60 * 1000, ...(weknoraBaseUrl && { weknora: { baseUrl: weknoraBaseUrl } }) }
    sessions.set(`Bearer ${accessToken}`, identity)
    return send(200, { ...identity, accessToken })
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  function credentials(code) {
    const entry = code === undefined ? accounts[0] : accounts.find(item => item.enterpriseCode === code)
    if (!entry) throw new Error('No demo account for the requested enterprise')
    return { enterpriseCode: entry.enterpriseCode, appCode, account: entry.account, password: entry.password }
  }
  return {
    origin, password: accounts[0].password,
    async cliToken(code) {
      const response = await fetch(new URL('/api/enterprise/login', origin), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(credentials(code)),
      })
      const result = await response.json()
      if (!response.ok || !result.accessToken) throw new Error('Enterprise test login did not issue a CLI token')
      return result.accessToken
    },
    async hostCookie(host, operatorCookie, code) {
      const response = await fetch(new URL('/enterprise-auth/login', host), {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: operatorCookie, origin: new URL(host).origin },
        body: JSON.stringify({ domain: origin, ...credentials(code) }), redirect: 'error',
      })
      const issued = response.headers.getSetCookie()[0]?.split(';', 1)[0]
      await response.body?.cancel()
      if (!response.ok || !issued) throw new Error(`Host rejected enterprise test login (HTTP ${response.status})`)
      return operatorCookie + '; ' + issued
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

if (import.meta.main) {
  const demo = await startDemoService({ port: Number(process.env.DSH_DEMO_PORT ?? 19191) })
  console.log(`测试服务域名 ${demo.origin}\n企业编码 DEMO\n应用编码 DSH\n账号 demo\n本次测试密码 ${demo.password}`)
}
