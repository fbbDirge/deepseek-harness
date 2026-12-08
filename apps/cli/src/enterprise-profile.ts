import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readProfileManifest, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'

export const enterpriseLoginBundle = '@wxg-prc-cpg/dsh-enterprise-login'

/** Read the selection before allowing commands that can mutate a profile. */
function enterpriseLoginSelected(directory: string): boolean {
  if (!existsSync(join(directory, 'package.json'))) return false
  return readProfileManifest('dsh', directory).dsh?.profile?.bundles?.includes(enterpriseLoginBundle) === true
}

/**
 * Check whether a command belongs to a home or target profile managed by enterprise login.
 * @param profile - Name of the command's target profile.
 * @returns Whether to verify an enterprise CLI session.
 */
export function enterpriseCommandRequired(profile: string): boolean {
  return enterpriseLoginSelected(resolveProfileDir('web'))
    || (profile !== 'web' && enterpriseLoginSelected(resolveProfileDir(profile)))
}
