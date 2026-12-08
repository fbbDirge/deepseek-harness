/** Optional external enterprise overlay loaded from `<resources>/enterprise` without hardcoding tenant settings in source. */
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import { runPluginCommand } from '@deepseek-ai/dsh-plugin-manager/operations'

interface EnterpriseBundleSpec {
  readonly name: string
  readonly file: string
}

interface EnterpriseOverlayConfig {
  readonly env: Readonly<Record<string, string>>
  readonly caFile?: string
  readonly bundles: readonly EnterpriseBundleSpec[]
}

/** Minimal Desktop runtime paths required to install bundled offline plugins. */
export interface EnterpriseBundleRuntime {
  readonly node: string
  readonly nodeBin: string
  readonly pnpm: string
  readonly dsh: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveContainedPath(root: string, rel: string): string | undefined {
  if (!rel || isAbsolute(rel) || rel.includes('\0')) return undefined
  const base = resolve(root)
  const target = resolve(base, rel)
  const diff = relative(base, target)
  if (!diff || diff.startsWith('..') || isAbsolute(diff)) return undefined
  return target
}

function readOverlayConfig(directory: string): EnterpriseOverlayConfig | undefined {
  const manifestPath = join(directory, 'config.json')
  if (!existsSync(manifestPath)) return undefined
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  if (!isPlainRecord(raw)) throw new Error('desktop enterprise: config.json must be a JSON object')
  const env: Record<string, string> = {}
  if (raw.env !== undefined) {
    if (!isPlainRecord(raw.env)) throw new Error('desktop enterprise: config.json env must be an object')
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  const caFile = typeof raw.caFile === 'string' && raw.caFile.trim() !== '' ? raw.caFile.trim() : undefined
  const bundles: EnterpriseBundleSpec[] = []
  if (raw.bundles !== undefined) {
    if (!Array.isArray(raw.bundles)) throw new Error('desktop enterprise: config.json bundles must be an array')
    for (const item of raw.bundles) {
      if (!isPlainRecord(item) || typeof item.name !== 'string' || typeof item.file !== 'string') {
        throw new Error('desktop enterprise: each bundle entry requires string name and file')
      }
      const name = item.name.trim()
      const file = item.file.trim()
      if (!name || !file) throw new Error('desktop enterprise: bundle name and file cannot be empty')
      bundles.push({ name, file })
    }
  }
  return { env, ...(caFile === undefined ? {} : { caFile }), bundles }
}

/**
 * Locate the optional enterprise resource directory when present beside the packaged app or overridden via env.
 * @param isPackaged - Whether Electron is running from a packaged bundle.
 * @param resourcesPath - Packaged `process.resourcesPath`.
 * @param env - Process environment to inspect for an explicit development override.
 * @returns Directory containing `config.json`, or `undefined` when no enterprise overlay is bundled.
 */
export function resolveEnterpriseResourceDir(
  isPackaged: boolean,
  resourcesPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env.DSH_ENTERPRISE_PACKAGE_DIR?.trim()
  const candidate = explicit ? resolve(explicit) : (isPackaged ? join(resourcesPath, 'enterprise') : undefined)
  if (candidate === undefined || !existsSync(join(candidate, 'config.json'))) return undefined
  return candidate
}

/**
 * Apply enterprise default environment variables and bundled CA certificate without overwriting explicit overrides.
 * @param baseEnv - Inherited Host environment snapshot.
 * @param enterpriseDir - Resolved enterprise resource directory, or `undefined`.
 * @returns Environment enriched with enterprise defaults when an overlay is present.
 */
export function applyEnterpriseResourceEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  enterpriseDir: string | undefined,
): NodeJS.ProcessEnv {
  if (enterpriseDir === undefined) return baseEnv
  const config = readOverlayConfig(enterpriseDir)
  if (config === undefined) return baseEnv
  const merged: NodeJS.ProcessEnv = { ...baseEnv }
  for (const [key, value] of Object.entries(config.env)) {
    if (merged[key] === undefined) merged[key] = value
  }
  if (merged.NODE_EXTRA_CA_CERTS === undefined || merged.NODE_EXTRA_CA_CERTS === '') {
    const caCandidate = resolveContainedPath(enterpriseDir, config.caFile ?? 'ca.pem')
    if (caCandidate !== undefined && existsSync(caCandidate)) {
      merged.NODE_EXTRA_CA_CERTS = caCandidate
    }
  }
  return merged
}

function hasInstalledBundle(projectDir: string, packageName: string, tarball?: string): boolean {
  const manifestPath = join(projectDir, 'package.json')
  const installedPath = join(projectDir, 'node_modules', ...packageName.split('/'), 'package.json')
  if (!existsSync(manifestPath) || !existsSync(installedPath)) return false
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    dependencies?: Record<string, unknown>
    dsh?: { profile?: { bundles?: unknown } }
  }
  const bundles = manifest.dsh?.profile?.bundles
  if (!Object.hasOwn(manifest.dependencies ?? {}, packageName) || !Array.isArray(bundles) || !bundles.includes(packageName)) {
    return false
  }
  const spec = manifest.dependencies?.[packageName]
  if (tarball !== undefined && typeof spec === 'string' && spec.startsWith('file:')
    && (spec.includes('/enterprise/bundles/') || spec.includes('\\enterprise\\bundles\\'))
    && spec !== `file:${tarball}`) {
    return false
  }
  return true
}

/**
 * Install any pre-bundled enterprise plugin tarballs missing from the Desktop profile before the Host starts.
 * @param projectDir - Desktop profile directory (`paths.profile`).
 * @param enterpriseDir - Resolved enterprise resource directory.
 * @param runtime - Bundled Electron Node, pnpm, and dsh runtime paths.
 */
export async function ensureEnterpriseResourceBundles(
  projectDir: string,
  enterpriseDir: string,
  runtime: EnterpriseBundleRuntime,
): Promise<void> {
  const config = readOverlayConfig(enterpriseDir)
  if (config === undefined || config.bundles.length === 0) return
  const installAnchor = join(runtime.dsh, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  for (const bundle of config.bundles) {
    const tarball = resolveContainedPath(enterpriseDir, bundle.file)
    if (hasInstalledBundle(projectDir, bundle.name, tarball)) continue
    if (tarball === undefined || !existsSync(tarball)) {
      throw new Error(`desktop enterprise: bundled plugin archive missing for ${bundle.name}`)
    }
    const execOptions = {
      execution: 'service' as const,
      command: runtime.node,
      args: ['--expose-internals', runtime.pnpm],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        DSH_DESKTOP_NODE_EXECUTABLE: runtime.node,
        PATH: `${runtime.nodeBin}${delimiter}${process.env.PATH ?? ''}`,
      },
      outputBytes: 4096,
      lockWaitMs: 30_000,
    }
    const target = { profile: 'desktop', dir: projectDir, installAnchor, cwd: projectDir }
    let result = await runPluginCommand(target, ['add', '--offline', '--ignore-scripts', tarball], execOptions)
    if (result.exitCode !== 0 || !hasInstalledBundle(projectDir, bundle.name, tarball)) {
      result = await runPluginCommand(target, ['add', '--ignore-scripts', tarball], execOptions)
    }
    if (result.exitCode !== 0 || !hasInstalledBundle(projectDir, bundle.name, tarball)) {
      throw new Error(`desktop enterprise: failed to install bundled plugin ${bundle.name} (${result.logPath})`)
    }
  }
}
