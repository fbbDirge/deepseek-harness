/** Read third-party bundle metadata for product source and composition checks. */
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { bundlePatchPaths, readProfileManifest, resolveBundleDir } from '../packages/boot/app-boot/src/profile.ts'

/**
 * Read a direct external production dependency at the same installation anchor the CLI uses.
 * The checks inspect its manifest and declared patch files, without loading its Node entry point.
 * @param cliDir - directory containing the CLI installation manifest.
 * @param dependencies - production dependencies declared by that manifest.
 * @param name - selected bundle's package name.
 * @returns package metadata and verified patch paths, or undefined for an undeclared external dependency.
 */
export function readInstalledProductBundle(cliDir: string, dependencies: Readonly<Record<string, string>>, name: string) {
  const spec = Object.hasOwn(dependencies, name) ? dependencies[name] : undefined
  if (typeof spec !== 'string' || spec.startsWith('workspace:')) return undefined
  const directory = realpathSync(resolveBundleDir('product composition', name, resolve(cliDir, 'package.json'), cliDir))
  const manifest = readProfileManifest('product composition', directory)
  if (manifest.name !== name || manifest.dsh?.bundle === undefined) {
    throw new Error(`Installed CLI dependency ${name} must declare its package name and dsh.bundle.patch`)
  }
  const paths = bundlePatchPaths(directory, manifest.dsh.bundle)
  if (paths.length === 0) throw new Error(`${name} must declare at least one bundle patch`)
  for (const path of paths) {
    const file = relative(directory, realpathSync(path))
    if (file === '..' || file.startsWith(`..${sep}`) || isAbsolute(file)) {
      throw new Error(`${name}: bundle patch outside the installed package: ${path}`)
    }
  }
  return { directory, manifest: { ...manifest, name }, paths }
}
