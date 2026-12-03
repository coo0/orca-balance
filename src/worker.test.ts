import { afterEach, assert, mockHost, mountWorker, test, type MockHost } from 'orca/testing'
import * as main from './worker'
import { type Account, type SaveAccount } from './protocol'

const originalFetch = globalThis.fetch
const originalInterval = globalThis.setInterval
const originalLocaleString = Date.prototype.toLocaleString
afterEach(() => {
  globalThis.fetch = originalFetch
  globalThis.setInterval = originalInterval
  Date.prototype.toLocaleString = originalLocaleString
  main.deactivate()
})
const gateway: SaveAccount = { name: '项目甲', provider: 'gateway', baseUrl: 'https://gateway.invalid/sub/v1/', key: 'Bearer mock-gateway' }
const deepseek: SaveAccount = { name: '开发团队', provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', key: 'mock-deepseek' }
function status(host: MockHost, slot: number) {
  return host.calls.filter(call => call.method === 'statusBar.update').map(call => call.params as {
    id: string; text?: string; visible: boolean; tooltip?: string; tone?: string
  }).filter(item => item.id === `balance-${slot}`).at(-1)
}

test('refreshes each account at startup, by click and by timer, with isolated errors and zero balances', async () => {
  const accounts: Account[] = [
    { id: 'key1', slot: 1, provider: 'deepseek', name: '开发团队', baseUrl: 'https://api.deepseek.com' },
    { id: 'key2', slot: 2, provider: 'gateway', name: '项目甲', baseUrl: 'https://gateway.invalid/sub' }
  ]
  const host = mockHost({ storage: { accounts }, secrets: {
    key1: JSON.stringify({ baseUrl: accounts[0].baseUrl, key: 'mock-deepseek' }),
    key2: JSON.stringify({ baseUrl: accounts[1].baseUrl, key: 'mock-gateway' })
  } })
  let tick!: () => Promise<unknown>
  globalThis.setInterval = ((callback: typeof tick, ms: number) => {
    assert.equal(ms, 300000)
    tick = callback
    return 1
  }) as typeof setInterval
  const requests: [string, string | null][] = []
  let fail = true
  globalThis.fetch = async (url, init) => {
    requests.push([String(url), new Headers(init?.headers).get('Authorization')])
    if (String(url).endsWith('/user/balance')) return Response.json({ balance_infos: [
      { currency: 'USD', total_balance: 20 }, { currency: 'CNY', total_balance: '0.00' }
    ] })
    return fail ? new Response('mock-private-response', { status: 401 }) : Response.json({ remaining: '7.25', unit: 'usd' })
  }
  const worker = await mountWorker(main, { host })
  await worker.command('refresh.1')
  await worker.command('refresh.2')
  assert.equal(status(host, 1)?.text, '开发团队 0.00 CNY')
  assert.equal(status(host, 2)?.text, '项目甲 不可用')
  assert.match(status(host, 2)?.tooltip ?? '', /HTTP 401/)
  assert.equal(status(host, 3)?.visible, false)
  assert.deepEqual(requests.slice(0, 2), [['https://api.deepseek.com/user/balance', 'Bearer mock-deepseek'], ['https://gateway.invalid/sub/v1/usage', 'Bearer mock-gateway']])
  const before = requests.length
  fail = false
  await worker.command('refresh.2')
  assert.equal(requests.length, before + 1)
  assert.equal(status(host, 2)?.text, '项目甲 $7.25')
  await tick()
  assert.equal(requests.length, before + 3)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('shows a DeepSeek balance and account availability independently', async () => {
  let isAvailable = false
  let amount = '12.30'
  globalThis.fetch = async () => Response.json({ is_available: isAvailable, balance_infos: [{ currency: 'CNY', total_balance: amount }] })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const draft = { ...deepseek, refreshMinutes: 0 }
  await worker.request('accounts.save', draft)
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '开发团队 12.30 CNY · 账户不可用')
  assert.equal(status(host, 1)?.tone, 'warning')
  assert.match(status(host, 1)?.tooltip ?? '', /账户不可用/)
  const preview = await worker.request('accounts.preview', draft)
  assert('footer' in preview)
  assert.equal(preview.footer, status(host, 1)?.text)

  isAvailable = true
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '开发团队 12.30 CNY')
  assert.equal(status(host, 1)?.tone, 'neutral')

  amount = '0.00'
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '开发团队 0.00 CNY')
  isAvailable = false
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '开发团队 0.00 CNY · 账户不可用')
  await worker.deactivate()
})

test('keeps the last successful amount and time through repeat network failures, then recovers', async () => {
  let time = '2026/12/3 09:00:00'
  Date.prototype.toLocaleString = () => time
  let amount: number | undefined
  globalThis.fetch = async () => {
    if (amount === undefined) throw new TypeError('simulated offline')
    return Response.json({ remaining: amount })
  }
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const saved = await worker.request('accounts.save', { ...gateway, refreshMinutes: 0 })
  assert('accounts' in saved)
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '项目甲 不可用')
  assert.equal(status(host, 1)?.tooltip, '项目甲 · 本次刷新失败：网络请求失败 · 点击刷新')

  amount = 7.25
  time = '2026/12/3 09:01:00'
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.tooltip, '项目甲 · 更新于 2026/12/3 09:01:00 · 点击刷新')

  amount = undefined
  time = '2026/12/3 09:02:00'
  await worker.request('accounts.save', { ...saved.accounts[0], timeoutSeconds: 1 })
  await worker.command('refresh.1')
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '项目甲 $7.25 · 刷新失败')
  assert.equal(status(host, 1)?.tone, 'warning')
  assert.equal(status(host, 1)?.tooltip, '项目甲 · 上次成功于 2026/12/3 09:01:00 · 本次刷新失败：网络请求失败 · 点击刷新')

  amount = 9.50
  time = '2026/12/3 09:03:00'
  await worker.command('refresh.1')
  assert.equal(status(host, 1)?.text, '项目甲 $9.50')
  assert.equal(status(host, 1)?.tone, 'neutral')
  assert.equal(status(host, 1)?.tooltip, '项目甲 · 更新于 2026/12/3 09:03:00 · 点击刷新')
  await worker.deactivate()
})

test('key and endpoint changes discard the cached amount and ignore pre-switch replies', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const saved = await worker.request('accounts.save', { ...gateway, refreshMinutes: 0 })
  assert('accounts' in saved)
  let account = saved.accounts[0]
  for (const change of [{ key: 'mock-rotated' }, { baseUrl: 'https://new-endpoint.invalid', key: 'mock-new-endpoint' }]) {
    globalThis.fetch = async () => Response.json({ remaining: 17 })
    await worker.command('refresh.1')
    assert.equal(status(host, 1)?.text, '项目甲 $17.00')

    let started!: () => void
    const start = new Promise<void>(resolve => { started = resolve })
    let finish!: (response: Response) => void
    globalThis.fetch = async () => {
      started()
      return new Promise(resolve => { finish = resolve })
    }
    const pending = worker.command('refresh.1')
    await start
    const result = await worker.request('accounts.save', { ...account, ...change })
    assert('accounts' in result)
    account = result.accounts[0]
    assert.equal(status(host, 1)?.text, '项目甲 待查询')

    globalThis.fetch = async () => { throw new TypeError('simulated offline') }
    await worker.command('refresh.1')
    finish(Response.json({ remaining: 88 }))
    await pending
    assert.equal(status(host, 1)?.text, '项目甲 不可用')
    assert.equal(status(host, 1)?.tooltip, '项目甲 · 本次刷新失败：网络请求失败 · 点击刷新')
  }
  await worker.deactivate()
})

test('displays explicit USD key usage and limit or falls back to the reported balance', async () => {
  const quota = { used: '117.534', limit: 2335, unit: 'USD' }
  const wallet = { remaining: 2220.198213483, unit: 'USD' }
  const cases = [
    { body: { remaining: '2203.981', unit: 'USD' }, text: 'pp $2203.98' },
    { body: { quota: { window: '7d', used: 6.5, limit: 500, unit: 'USD' }, usage: { total: { actual_cost: 1000 } } }, text: 'pp $6.50/$500.00' },
    { body: { ...wallet, mode: 'quota_limited', quota }, text: 'pp $117.53/$2335.00' },
    { body: { quota: { used: 0, limit: '6.255', unit: 'usd' } }, text: 'pp $0.00/$6.26' },
    { body: { ...wallet, mode: 'unrestricted', usage: { total: { actual_cost: 117.53 } }, rate_limits: [quota] }, text: 'pp $2220.20' },
    { body: { ...wallet, quota: { ...quota, used: null } }, text: 'pp $2220.20' },
    { body: { ...wallet, quota: { ...quota, limit: ' ' } }, text: 'pp $2220.20' },
    { body: { ...wallet, quota: { ...quota, limit: 0 } }, text: 'pp $2220.20' },
    { body: { ...wallet, quota: { used: 1, limit: 2 } }, text: 'pp $2220.20' },
    { body: { remaining: 3, unit: 'EUR', quota: { ...quota, unit: 'EUR' } }, text: 'pp 3 EUR' },
    { body: { quota: { ...quota, used: false } }, text: 'pp 不可用' },
  ]
  let response = cases[0].body
  globalThis.fetch = async () => Response.json(response)
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  await worker.request('accounts.save', { ...gateway, name: 'pp' })
  for (const { body, text } of cases) {
    response = body
    await worker.command('refresh.1')
    assert.equal(status(host, 1)?.text, text)
  }
  await worker.deactivate()
})

test('adds and renames without changing identity, key, provider, endpoint or displayed balance', async () => {
  globalThis.fetch = async () => Response.json({ remaining: 0 })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const add = await worker.request('accounts.save', gateway)
  assert('accounts' in add)
  const account = add.accounts[0]
  assert.equal(account.baseUrl, 'https://gateway.invalid/sub')
  await worker.command('refresh.1')
  const saved = host.data().secrets
  const writes = host.callsOf('secrets.set').length
  assert.equal(await worker.request('accounts.save', { ...account, name: '夜班组' }).then(r => 'accounts' in r), true)
  assert.equal(status(host, 1)?.text, '夜班组 $0.00')
  assert.deepEqual(await worker.request('accounts.list'), [{ ...account, name: '夜班组' }])
  assert.deepEqual(host.data().secrets, saved)
  assert.equal(host.callsOf('secrets.set').length, writes)
  const changed = await worker.request('accounts.save', { ...account, baseUrl: 'https://elsewhere.invalid' })
  assert('error' in changed)
  assert(!JSON.stringify([host.data().storage, host.data().settings, worker.logs, worker.posts, add, status(host, 1)]).includes('mock-gateway'))
  await worker.request('accounts.remove', { id: account.id })
  assert.deepEqual(host.data().secrets, {})
  assert.deepEqual(host.data().storage, { accounts: [] })
  assert.equal(status(host, 1)?.visible, false)
  await worker.deactivate()
})

test('late replies cannot resurrect a removed account or overwrite its replacement', async () => {
  let started!: () => void
  const start = new Promise<void>(resolve => { started = resolve })
  let finish!: (r: Response) => void
  globalThis.fetch = async url => {
    if (!String(url).endsWith('/user/balance')) return Response.json({ remaining: 51 })
    started()
    return new Promise(resolve => { finish = resolve })
  }
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const added = await worker.request('accounts.save', deepseek)
  assert('accounts' in added)
  await start
  const slow = worker.command('refresh.1')
  await worker.request('accounts.remove', { id: added.accounts[0].id })
  assert.equal(status(host, 1)?.visible, false)
  await worker.request('accounts.save', gateway)
  await worker.command('refresh.1')
  finish(Response.json({ balance_infos: [{ total_balance: 123 }] }))
  await slow
  assert.equal(status(host, 1)?.text, '项目甲 $51.00')
  await worker.deactivate()
})

test('concurrent additions respect eight slots and keep individual keys', async () => {
  globalThis.fetch = async () => Response.json({ remaining: 1 })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const results = await Promise.all(Array.from({ length: 9 }, (_, i) => worker.request('accounts.save', { ...gateway, name: `项目 ${i}`, key: `mock-${i}` })))
  assert.equal(results.filter(r => 'accounts' in r).length, 8)
  assert.equal(Object.keys(host.data().secrets).length, 8)
  assert.deepEqual((await worker.request('accounts.list')).map(a => a.slot), [1, 2, 3, 4, 5, 6, 7, 8])
  await worker.deactivate()
})

test('switching endpoints uses the replacement key and preserves the other account', async () => {
  const requests: string[] = []
  globalThis.fetch = async (url, init) => {
    requests.push(`${url} ${new Headers(init?.headers).get('Authorization')}`)
    return Response.json({ remaining: 3 })
  }
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  await worker.request('accounts.save', gateway)
  await worker.request('accounts.save', { ...gateway, name: '独立账号', key: 'mock-other' })
  const [first, other] = await worker.request('accounts.list')
  const changed = await worker.request('accounts.save', { ...first, baseUrl: 'https://next.invalid/v1', key: 'mock-new' })
  assert('accounts' in changed)
  assert.deepEqual(changed.accounts, [{ ...first, baseUrl: 'https://next.invalid' }, other])
  await worker.command('refresh.1')
  assert.equal(requests.at(-1), 'https://next.invalid/v1/usage Bearer mock-new')
  await worker.command('refresh.2')
  assert.equal(requests.at(-1), 'https://gateway.invalid/sub/v1/usage Bearer mock-other')
  assert(!JSON.stringify(host.data().secrets).includes('mock-gateway'))
  await worker.deactivate()
})

test('storage failures roll back staged credentials and malformed responses do not become zero', async () => {
  globalThis.fetch = async () => Response.json({ remaining: null })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  await worker.request('accounts.save', gateway)
  await worker.command('refresh.1')
  assert.match(status(host, 1)?.tooltip ?? '', /有效余额/)
  const before = host.data()
  const [prior] = await worker.request('accounts.list')
  host.respond('storage.set', () => { throw new Error('simulated write failure') })
  assert('error' in await worker.request('accounts.save', { ...prior, key: 'mock-replacement' }))
  assert.deepEqual(host.data(), before)
  assert('error' in await worker.request('accounts.remove', { id: prior.id }))
  assert.deepEqual(host.data(), before)
  await worker.deactivate()
})
