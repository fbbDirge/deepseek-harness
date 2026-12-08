import { readFileSync } from 'node:fs'

const packageManifest = import.meta.resolve('@deepseek-ai/dsh-host-enterprise-login/package.json')
const assets = new Map<string, { file: string; type: string }>([
  ['/enterprise-auth/', { file: 'index.html', type: 'text/html' }],
  ['/enterprise-auth/session.js', { file: 'session.js', type: 'text/javascript' }],
  ['/enterprise-auth/app.js', { file: 'app.js', type: 'text/javascript' }],
  ['/enterprise-auth/style.css', { file: 'style.css', type: 'text/css' }],
])

/** Serve the sign-in document and its two same-origin assets before the product is admitted. */
export function enterpriseAsset(path: string): Response | undefined {
  const asset = assets.get(path)
  if (!asset) return
  return new Response(readFileSync(new URL(`./assets/${asset.file}`, packageManifest), 'utf8'), {
    headers: {
      'content-type': `${asset.type}; charset=utf-8`,
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  })
}
