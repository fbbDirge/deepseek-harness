/** Loopback enterprise service used by the HTTP integration tests. */
type GrantIssuer = (identity: {
  tenant: { code: string; name: string }; appCode: string; user: { id: string; name: string }; expiresAt: number
}, request: Record<string, unknown>) => object | Promise<object>
export function startDemoService(options?: {
  password?: string
  port?: number
  enterpriseCode?: string
  weknoraBaseUrl?: string
  accounts?: Array<{ enterpriseCode: string; account: string; password: string; userId?: string; name?: string }>
  issueWeknoraGrant?: GrantIssuer
  issueMarketGrant?: GrantIssuer
  issueGatewaySession?: GrantIssuer
  onGatewayRevoke?: GrantIssuer
}): Promise<{
  origin: string
  password: string
  cliToken(this: void, enterpriseCode?: string): Promise<string>
  hostCookie(this: void, host: string, operatorCookie: string, enterpriseCode?: string): Promise<string>
  close(this: void): Promise<void>
}>
