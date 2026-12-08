import { startDemoService } from '../../../../packages/host/enterprise-login/tests/demo-service.mjs'

type Demo = Awaited<ReturnType<typeof startDemoService>>
let fixture: { demo: Demo; accessToken: string } | undefined

/** Obtain a real, short-lived identity for CLI child processes in this test suite. */
export async function startCliTestIdentity(): Promise<() => Promise<void>> {
  const demo = await startDemoService()
  try {
    fixture = { demo, accessToken: await demo.cliToken() }
    const environment = cliTestIdentityEnvironment()
    const previous = Object.keys(environment).map(key => [key, process.env[key]] as const)
    Object.assign(process.env, environment)
    return async () => {
      fixture = undefined
      for (const [key, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(process.env, key)
        else process.env[key] = value
      }
      await demo.close()
    }
  } catch (error) {
    await demo.close()
    throw error
  }
}

/** Reinstall only fixture-issued credentials in child environments which scrub DSH or token variables. */
export function cliTestIdentityEnvironment(): Record<string, string> {
  if (!fixture) throw new Error('CLI enterprise identity fixture is not running')
  return {
    DSH_ENTERPRISE_ORIGINS: fixture.demo.origin, DSH_ENTERPRISE_SERVICE_ORIGIN: fixture.demo.origin,
    DSH_ENTERPRISE_ACCESS_TOKEN: fixture.accessToken,
  }
}

/** Body for authenticating a real Web child with this suite's temporary enterprise identity. */
export function cliTestLoginBody(): string {
  if (!fixture) throw new Error('CLI enterprise identity fixture is not running')
  return JSON.stringify({ domain: fixture.demo.origin, enterpriseCode: 'DEMO', appCode: 'DSH', account: 'demo', password: fixture.demo.password })
}

/** Combine both browser credentials for Web API tests which log in without a browser. */
export async function cliTestWebCookie(origin: string, operatorCookie: string): Promise<string> {
  if (!fixture) throw new Error('CLI enterprise identity fixture is not running')
  return fixture.demo.hostCookie(origin, operatorCookie)
}
