/** Durable employee session credential for a bound single-user DSH home. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Verified session reference persisted for silent Desktop resume on a bound employee home. */
export interface StoredEnterpriseSession {
  readonly origin: string
  readonly enterpriseCode: string
  readonly appCode: string
  readonly userId: string
  readonly credential: string
}

function nonEmpty(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength ? value : undefined
}

/**
 * Load a previously persisted bound employee session from disk.
 * @param path - Deployment-owned file path scoped to the DSH home.
 * @returns Stored session data, or `undefined` if absent or malformed.
 */
export function readStoredEnterpriseSession(path: string): StoredEnterpriseSession | undefined {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch { return undefined }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    if (record.version !== 1) return undefined
    const origin = nonEmpty(record.origin, 2048)
    const enterpriseCode = nonEmpty(record.enterpriseCode, 128)
    const appCode = nonEmpty(record.appCode, 128)
    const userId = nonEmpty(record.userId, 256)
    const credential = nonEmpty(record.credential, 8192)
    if (!origin || !enterpriseCode || !appCode || !userId || !credential || !/^[\x21-\x7e]{1,8192}$/u.test(credential)) {
      return undefined
    }
    return { origin, enterpriseCode, appCode, userId, credential }
  } catch {
    return undefined
  }
}

/**
 * Atomically persist the bound employee's verified enterprise session credential with owner-only permissions.
 * @param path - Deployment-owned file path scoped to the DSH home.
 * @param record - Verified identity fields and enterprise session token.
 */
export function writeStoredEnterpriseSession(path: string, record: StoredEnterpriseSession): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + '.' + randomUUID() + '.tmp'
  const payload = JSON.stringify({
    version: 1,
    origin: record.origin,
    enterpriseCode: record.enterpriseCode,
    appCode: record.appCode,
    userId: record.userId,
    credential: record.credential,
  }) + '\n'
  writeFileSync(temp, payload, { mode: 0o600, flag: 'wx' })
  try {
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* ignore cleanup error */ }
    throw error
  }
}

/**
 * Remove the persisted employee session file when signing out or after revocation.
 * @param path - Deployment-owned file path scoped to the DSH home.
 */
export function clearStoredEnterpriseSession(path: string): void {
  try { unlinkSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
