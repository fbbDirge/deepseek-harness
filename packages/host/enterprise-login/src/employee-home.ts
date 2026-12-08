/** Durable ownership of the sessions, credentials and workspaces in a local employee's DSH home. */
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

interface Owner {
  origin: string
  enterpriseCode: string
  appCode: string
  userId: string
}

/**
 * An employee's first verified interactive login claims an empty home. Concurrent Hosts publish
 * complete records with an exclusive hard link. A failed claim never replaces the winning record.
 * @param path - deployment-owned path scoped to the DSH home, shared by all of its profiles.
 * @param owner - identity from the authenticated service response, without passwords or tokens.
 * @param missing - whether an unclaimed home may be used, must reject access, or should be claimed.
 * @returns Whether the verified employee owns this home or may use an unclaimed home.
 */
export function matchesEmployeeHome(path: string, owner: Owner, missing: 'allow' | 'deny' | 'claim'): boolean {
  const expected = JSON.stringify([owner.origin, owner.enterpriseCode, owner.appCode, owner.userId]) + '\n'
  try { return readFileSync(path, 'utf8') === expected }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (missing !== 'claim') return missing === 'allow'
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, expected, { mode: 0o600, flag: 'wx' })
  try {
    try { linkSync(temp, path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    return readFileSync(path, 'utf8') === expected
  } finally { unlinkSync(temp) }
}
