import { afterAll, beforeAll, expect } from 'vitest'

// Only CLI suites which exercise a running profile need an upstream identity.
// Unit tests for other packages also share these Vitest configs.
const path = expect.getState().testPath?.replaceAll('\\', '/')
if (path?.includes('/apps/cli/tests/') && (
  path.endsWith('.e2e.ts') || path.endsWith('/source-launch.compat.spec.ts') || path.endsWith('/resolved-profile-boot.spec.ts')
)) {
  let close: (() => Promise<void>) | undefined
  beforeAll(async () => {
    const { startCliTestIdentity } = await import('./enterprise-identity.ts')
    close = await startCliTestIdentity()
  })
  afterAll(() => close?.())
}
