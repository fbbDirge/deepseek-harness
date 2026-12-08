import { chromium, type Browser } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { launchWebScaffold, webSnapshotMode, type WebScaffold } from './scaffold.ts'

interface DemoService { origin: string; password: string; close(): Promise<void> }

describe.skipIf(webSnapshotMode() === 'record')('enterprise login in the shipped Web composition', () => {
  let service: DemoService
  let scaffold: WebScaffold
  let browser: Browser

  beforeAll(async () => {
    const fixture = new URL('../../../packages/host/enterprise-login/tests/demo-service.mjs', import.meta.url)
    const { startDemoService } = await import(fixture.href) as { startDemoService: () => Promise<DemoService> }
    service = await startDemoService()
    vi.stubEnv('DSH_ENTERPRISE_ORIGINS', service.origin)
    scaffold = await launchWebScaffold({ enterpriseLogin: true })
    browser = await chromium.launch()
  })

  afterAll(async () => {
    try {
      await browser?.close()
      await scaffold?.close()
    } finally {
      vi.unstubAllEnvs()
      await service?.close()
    }
  })

  it('requires tenant resolution and a valid password to open DSH, then closes access on logout', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' })
    onTestFinished(() => context.close())
    const page = await context.newPage()
    await page.goto(scaffold.authenticatedUrl)
    await page.getByRole('heading', { name: '平台与应用' }).waitFor()
    const proceed = page.getByRole('button', { name: '保存并去登录' })
    const lookup = page.getByRole('button', { name: '解析', exact: true })
    expect(await proceed.isEnabled()).toBe(false)
    const company = page.getByLabel('企业编码', { exact: true })
    await company.fill('DEMO')
    await lookup.click()
    await page.getByText('示例企业', { exact: true }).waitFor()

    const domain = page.getByLabel('自定义服务地址')
    await domain.fill('example.com')
    expect(await proceed.isEnabled()).toBe(false)
    await page.getByText('登录请求地址：https://example.com/api/enterprise/login', { exact: true }).waitFor()
    await lookup.click()
    await page.getByRole('alert').filter({ hasText: '可信域名' }).waitFor()
    await domain.fill(service.origin)
    await lookup.click()
    await proceed.click()

    const account = page.getByLabel('企业账号', { exact: true })
    const password = page.getByLabel('密码', { exact: true })
    const login = page.getByRole('button', { name: '登录 DSH' })
    await account.fill('demo')
    await password.fill('incorrect-password')
    await login.click()
    await page.getByRole('alert').filter({ hasText: '认证失败' }).waitFor()
    expect(await password.inputValue()).toBe('')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)

    await page.setViewportSize({ width: 1240, height: 820 })
    await page.reload()
    await account.fill('demo')
    await password.fill(service.password)
    await login.click()
    await page.locator('[data-composer-input]').first().waitFor({ timeout: 30_000 })
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.enterprise.connection.v1') ?? 'null') as unknown))
      .toEqual({ domain: service.origin, enterpriseCode: 'DEMO', appCode: 'DSH' })

    const otherTab = await context.newPage()
    await otherTab.goto(scaffold.baseUrl)
    await otherTab.locator('[data-composer-input]').first().waitFor()
    await page.getByRole('button', { name: /账号菜单|Account menu/ }).click()
    await page.getByRole('menuitem', { name: /企业账号与登录|Enterprise session/ }).click()
    await page.getByRole('button', { name: '退出登录' }).click()
    await otherTab.waitForURL(url => url.pathname === '/enterprise-auth/')
    await otherTab.getByRole('heading', { name: '企业账号登录' }).waitFor()
    expect(await otherTab.locator('[data-composer-input]').count()).toBe(0)
    await page.getByRole('button', { name: '清空本地配置' }).click()
    await page.goto(scaffold.baseUrl)
    await company.waitFor()
    expect(await company.inputValue()).toBe('')
    expect(await page.locator('[data-composer-input]').count()).toBe(0)
  })
})

it.skipIf(webSnapshotMode() === 'record')('opens a provisioned employee installation directly at account sign-in and authorizes its knowledge base', async () => {
  const fixture = new URL('../../../packages/host/enterprise-login/tests/demo-service.mjs', import.meta.url)
  const { startDemoService } = await import(fixture.href) as typeof import('../../../packages/host/enterprise-login/tests/demo-service.mjs')
  const target = 'https://kb.example/api/v1'
  const service = await startDemoService({ weknoraBaseUrl: target })
  onTestFinished(() => service.close())
  vi.stubEnv('DSH_ENTERPRISE_ORIGINS', service.origin)
  vi.stubEnv('DSH_ENTERPRISE_MARKET_MODE', 'enterprise')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_URL', 'https://catalog.example/enterprise.json')
  vi.stubEnv('DSH_ENTERPRISE_MARKET_BINDING', JSON.stringify({ origin: service.origin, enterpriseCode: 'DEMO', appCode: 'DSH', weknoraBaseUrl: target }))
  vi.stubEnv('DSH_ENTERPRISE_WEKNORA_PROFILE_MODE', 'employee')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const host = await launchWebScaffold({ enterpriseLogin: true })
  onTestFinished(() => host.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage()
  await page.goto(host.authenticatedUrl)
  await page.getByRole('heading', { name: '企业账号登录' }).waitFor()
  expect(await page.getByLabel('企业编码', { exact: true }).isVisible()).toBe(false)
  await page.getByLabel('企业账号', { exact: true }).fill('demo')
  await page.getByLabel('密码', { exact: true }).fill(service.password)
  await page.getByRole('button', { name: '登录 DSH' }).click()
  await page.locator('[data-composer-input]').first().waitFor({ timeout: 30_000 })
  expect(await page.evaluate(async (): Promise<unknown> => (await fetch('/enterprise-auth/session')).json())).toMatchObject({
    authenticated: true, user: { id: 'demo-user' }, weknora: { baseUrl: target, authorizationReady: true },
  })
})
