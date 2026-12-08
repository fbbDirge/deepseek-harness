import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyEnterpriseResourceEnvironment,
  ensureEnterpriseResourceBundles,
  resolveEnterpriseResourceDir,
} from '../src/enterprise-config.ts'

const temps: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-enterprise-cfg-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('desktop enterprise resource overlay', () => {
  it('stays a no-op when no enterprise resource directory exists', () => {
    const root = makeTempDir()
    expect(resolveEnterpriseResourceDir(true, root, {})).toBeUndefined()
    expect(resolveEnterpriseResourceDir(false, root, {})).toBeUndefined()
    const baseEnv = { EXISTING: '1' }
    expect(applyEnterpriseResourceEnvironment(baseEnv, undefined)).toBe(baseEnv)
  })

  it('applies config.json defaults and bundled ca.pem without clobbering explicit env vars', () => {
    const root = makeTempDir()
    const enterpriseDir = join(root, 'enterprise')
    mkdirSync(enterpriseDir, { recursive: true })
    writeFileSync(join(enterpriseDir, 'ca.pem'), '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n')
    writeFileSync(join(enterpriseDir, 'config.json'), JSON.stringify({
      env: {
        DSH_ENTERPRISE_ORIGINS: 'https://id.example:8094',
        DSH_ENTERPRISE_WEKNORA_PROFILE_MODE: 'employee',
        DSH_ENTERPRISE_MARKET_MODE: 'enterprise',
      },
    }))

    expect(resolveEnterpriseResourceDir(true, root, {})).toBe(enterpriseDir)
    const merged = applyEnterpriseResourceEnvironment({
      DSH_ENTERPRISE_ORIGINS: 'https://override.example',
    }, enterpriseDir)
    expect(merged.DSH_ENTERPRISE_ORIGINS).toBe('https://override.example')
    expect(merged.DSH_ENTERPRISE_WEKNORA_PROFILE_MODE).toBe('employee')
    expect(merged.DSH_ENTERPRISE_MARKET_MODE).toBe('enterprise')
    expect(merged.NODE_EXTRA_CA_CERTS).toBe(join(enterpriseDir, 'ca.pem'))
  })

  it('rejects path traversal in caFile and skips already-installed bundles', async () => {
    const root = makeTempDir()
    const enterpriseDir = join(root, 'enterprise')
    const profileDir = join(root, 'profile')
    mkdirSync(enterpriseDir, { recursive: true })
    mkdirSync(join(profileDir, 'node_modules', '@wxg-prc-cpg', 'dsh-enterprise-login'), { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { '@wxg-prc-cpg/dsh-enterprise-login': 'file:./login.tgz' },
      dsh: { profile: { bundles: ['@wxg-prc-cpg/dsh-enterprise-login'] } },
    }))
    writeFileSync(join(profileDir, 'node_modules', '@wxg-prc-cpg', 'dsh-enterprise-login', 'package.json'), JSON.stringify({
      name: '@wxg-prc-cpg/dsh-enterprise-login',
    }))
    writeFileSync(join(enterpriseDir, 'config.json'), JSON.stringify({
      caFile: '../outside.pem',
      bundles: [{ name: '@wxg-prc-cpg/dsh-enterprise-login', file: 'bundles/login.tgz' }],
    }))

    const merged = applyEnterpriseResourceEnvironment({}, enterpriseDir)
    expect(merged.NODE_EXTRA_CA_CERTS).toBeUndefined()
    await expect(ensureEnterpriseResourceBundles(profileDir, enterpriseDir, {
      node: process.execPath,
      nodeBin: root,
      pnpm: join(root, 'pnpm.mjs'),
      dsh: root,
    })).resolves.toBeUndefined()
  })
})
