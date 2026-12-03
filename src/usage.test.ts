import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { remainingTemplate, sub2apiScript, weekTemplate, type Account, type SaveAccount } from './protocol'

const originalFetch = globalThis.fetch
const originalInterval = globalThis.setInterval
afterEach(() => { globalThis.fetch = originalFetch; globalThis.setInterval = originalInterval; main.deactivate() })
const draft: SaveAccount = { name: 'pp', provider: 'script', baseUrl: 'https://usage.invalid', key: 'synthetic-private-key', script: sub2apiScript, template: weekTemplate, refreshMinutes: 0 }

function fixture(request: object, extractor: string) {
  return `({ request: ${JSON.stringify(request)}, extractor(response) { ${extractor} } })`
}
const get = { url: '{{baseUrl}}/v1/usage', method: 'GET', headers: { Authorization: 'Bearer {{apiKey}}' } }

test('previews Sub2API draft and both templates without writing or changing a live legacy account', async () => {
  const legacy: Account = { id: 'pp-original', slot: 1, name: 'pp', provider: 'gateway', baseUrl: draft.baseUrl, refreshMinutes: 0 }
  const host = mockHost({ storage: { accounts: [legacy] }, secrets: { [legacy.id]: JSON.stringify({ baseUrl: legacy.baseUrl, key: draft.key }) } })
  let week: Record<string, number> = { weekly_usage_usd: 0, weekly_limit_usd: 2203.98 }
  const urls: string[] = []
  globalThis.fetch = async (url, init) => {
    urls.push(String(url)); assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${draft.key}`)
    return Response.json({ remaining: 999, subscription: { ...week, monthly_limit_usd: 22222 }, usage: { total: 888 } })
  }
  const worker = await mountWorker(main, { host })
  await worker.command('refresh.1')
  const before = host.data(), updates = host.callsOf('statusBar.update').length, posts = worker.posts.length
  const sample = { ...draft, id: legacy.id, key: undefined }
  const first = await worker.request('accounts.preview', sample)
  assert('fields' in first)
  assert.deepEqual(first.fields, { used: 0, remaining: 2203.98, total: 2203.98, unit: 'USD' })
  assert.equal(first.footer, 'pp $0.00/$2203.98')
  week = { weekly_usage_usd: 1.256, weekly_limit_usd: 2203.98 }
  const second = await worker.request('accounts.preview', { ...sample, template: remainingTemplate })
  assert('footer' in second); assert.equal(second.footer, 'pp $2202.72')
  week = { weekly_usage_usd: 0, weekly_limit_usd: 0 }
  const zero = await worker.request('accounts.preview', sample)
  assert('footer' in zero); assert.equal(zero.footer, 'pp $0.00/$0.00')
  week = {}
  for (const template of [weekTemplate, remainingTemplate]) {
    const absent = await worker.request('accounts.preview', { ...sample, template })
    assert('footer' in absent)
    assert.equal(absent.footer, 'pp 接口未返回周额度')
    assert.equal(absent.detail, '接口未返回周额度')
  }
  week = { weekly_usage_usd: 0 }
  const missing = await worker.request('accounts.preview', sample)
  assert('footer' in missing); assert.equal(missing.footer, 'pp $0.00/—')
  assert.deepEqual(host.data(), before); assert.equal(host.callsOf('statusBar.update').length, updates); assert.equal(worker.posts.length, posts)
  assert.deepEqual(await worker.request('accounts.list'), [legacy]); assert(urls.every(u => u === draft.baseUrl + '/v1/usage'))
  const beforeSave = urls.length
  const saved = await worker.request('accounts.save', sample)
  assert('accounts' in saved); assert.equal(saved.accounts[0].id, legacy.id)
  assert.equal(urls.length, beforeSave) // Zero also disables the automatic query on save.
  await worker.command('refresh.1')
  const count = urls.length
  await worker.request('accounts.save', { ...sample, template: '{{name}} {{remaining}}' })
  assert.equal(urls.length, count)
  assert.equal((host.callsOf('statusBar.update').at(-1) as {text:string}).text, 'pp —')
  assert.deepEqual(host.data().secrets, before.secrets)
  await worker.deactivate()
})

test('a stored 0.2.0 Sub2API preset shows missing, zero and valid weekly amounts in the status bar', async () => {
  const legacy = `({
  request: {
    url: "/v1/usage",
    method: "GET",
    headers: { Authorization: "Bearer {{apiKey}}" }
  },
  extractor(response) {
    const week = response.subscription
    return {
      used: week?.weekly_usage_usd,
      total: week?.weekly_limit_usd,
      remaining: week?.weekly_usage_usd != null && week?.weekly_limit_usd != null
        ? week.weekly_limit_usd - week.weekly_usage_usd : undefined,
      unit: "USD"
    }
  }
})`
  const account: Account = { id: 'old-preset', slot: 1, name: 'pp', provider: 'script', baseUrl: draft.baseUrl, script: legacy, template: weekTemplate, refreshMinutes: 0 }
  const host = mockHost({ storage: { accounts: [account] }, secrets: { [account.id]: JSON.stringify({ baseUrl: account.baseUrl, key: draft.key }) } })
  let week: Record<string, number> | undefined = {}
  globalThis.fetch = async () => Response.json({ subscription: week })
  const worker = await mountWorker(main, { host })
  for (const subscription of [{}, undefined]) {
    week = subscription
    await worker.command('refresh.1')
    const status = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string; tooltip: string }
    assert.equal(status.text, 'pp 接口未返回周额度')
    assert.equal(status.tone, 'warning')
    assert.equal(status.tooltip, 'pp · 接口未返回周额度 · 点击刷新')
  }
  for (const [used, limit, label] of [[0, 0, 'pp $0.00/$0.00'], [1.25, 2203.98, 'pp $1.25/$2203.98']] as const) {
    week = { weekly_usage_usd: used, weekly_limit_usd: limit }
    await worker.command('refresh.1')
    const status = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
    assert.equal(status.text, label)
    assert.equal(status.tone, 'neutral')
  }
  await worker.deactivate()
})

test('keeps literal credentials out of settings and a legacy endpoint echo out of previews', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const key = 'secretFixture'
  const input = { ...draft, key, script: fixture(get, `return { extra: "${key}" }`) }
  assert('error' in await worker.request('accounts.save', input))
  assert('error' in await worker.request('accounts.preview', input))
  globalThis.fetch = async () => Response.json({ remaining: 20, unit: key })
  const legacy = await worker.request('accounts.preview', { ...draft, provider: 'gateway', key })
  assert('error' in legacy)
  assert(!JSON.stringify([legacy, host.data(), worker.posts, worker.logs]).includes(key))
  await worker.deactivate()
})

test('previews exactly the label Orca accepts when extracted text exceeds status bar limits', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const message = '套餐'.repeat(128)
  globalThis.fetch = async () => Response.json({ message })
  const input = { ...draft, script: fixture(get, 'return { isValid: false, invalidMessage: response.message }'), template: '{{invalidMessage}}' }
  const result = await worker.request('accounts.preview', input)
  assert('footer' in result); assert.equal(result.footer, message.slice(0, 63) + '…')
  await worker.request('accounts.save', input)
  await worker.command('refresh.1')
  const item = host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
  assert.equal(item.text, result.footer); assert.equal(item.tooltip.length, 256)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('uses the origin weekly endpoint for a versioned base and preserves explicit custom paths', async () => {
  const worker = await mountWorker(main)
  const urls: string[] = []
  globalThis.fetch = async url => { urls.push(String(url)); return Response.json({}) }
  const versioned = { ...draft, baseUrl: 'https://example.invalid/team/v1/' }
  const weekly = await worker.request('accounts.preview', versioned)
  assert('footer' in weekly); assert.equal(weekly.footer, 'pp 接口未返回周额度')
  const custom = fixture({ ...get, url: '{{baseUrl}}/billing' }, 'return { used: 0, unit: "$" }')
  const sample = await worker.request('accounts.preview', { ...versioned, script: custom })
  assert('footer' in sample); assert.equal(sample.footer, 'pp $0.00/—')
  assert.deepEqual(urls, ['https://example.invalid/v1/usage', 'https://example.invalid/team/v1/billing'])
  await worker.deactivate()
})

test('POST expands credentials only in the HTTP worker and returns only the eight typed fields', async () => {
  const worker = await mountWorker(main)
  const script = fixture({ url: '{{baseUrl}}/query', method: 'POST', headers: { 'X-API-Key': '{{apiKey}}' }, body: '{"key":"{{apiKey}}"}' }, `
    if ([typeof fetch, typeof process, typeof require, typeof orca, typeof std, typeof os].some(t => t !== 'undefined')) throw 0
    return { isValid: false, invalidMessage: '已停用', remaining: 0, unit: 'USD', planName: 'A', total: 10000, used: 0, extra: response.echo + ':' + typeof response.headers, unwanted: response.raw }
  `)
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), draft.baseUrl + '/query'); assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error')
    assert.equal(new Headers(init?.headers).get('X-API-Key'), draft.key); assert.equal(init?.body, JSON.stringify({ key: draft.key }))
    return Response.json({ echo: draft.key, headers: { 'X-API-Key': draft.key }, raw: 'unprinted-private-response' })
  }
  const result = await worker.request('accounts.preview', { ...draft, script, template: '{{name}} {{isValid}} {{used}}/{{total}} {{remaining}} {{unit}} {{planName}} {{invalidMessage}} {{extra}}' })
  assert('fields' in result); assert.equal(Object.keys(result.fields!).length, 8)
  assert.equal(result.footer, 'pp false $0.00/$10000.00 $0.00 USD A 已停用 [已隐藏]:undefined')
  assert(!JSON.stringify([result,worker.logs,worker.posts]).match(/synthetic-private-key|unprinted-private-response|X-API-Key/))
  const assembled = fixture(get, 'return { extra: response.prefix + response.suffix }')
  globalThis.fetch = async () => Response.json({ prefix: 'synthetic-private-', suffix: 'key' })
  const echoed = await worker.request('accounts.preview', { ...draft, script: assembled, template: '{{name}} {{extra}}' })
  assert('footer' in echoed); assert.equal(echoed.footer, 'pp [已隐藏]')
  await worker.deactivate()
})

test('rejects cross-origin, downgraded, header-rerouted and unsupported requests before HTTP', async () => {
  const worker = await mountWorker(main)
  let sent = 0
  globalThis.fetch = async () => { sent++; return Response.json({}) }
  for (const req of [{ ...get, url: 'https://other.invalid' }, { ...get, url: '//other.invalid/usage' }, { ...get, url: 'http://usage.invalid/a' },
    { ...get, url: 'https://usage.invalid:444/a' }, { ...get, headers: { Host: 'other.invalid' } }, { ...get, method: 'DELETE' }]) {
    const result = await worker.request('accounts.preview', { ...draft, script: fixture(req, 'return {}') })
    assert('error' in result)
  }
  assert.equal(sent, 0)
  const huge = await worker.request('accounts.preview', { ...draft, script: sub2apiScript + ' '.repeat(8192) })
  assert('error' in huge)
  await worker.deactivate()
})

test('refuses redirects and oversized or malformed responses without exposing response text', async () => {
  const worker = await mountWorker(main)
  const responses = [
    new Response('private-body', { status: 302, headers: { Location: 'https://other.invalid/' } }),
    new Response('private-body'),
    Response.json({ extra: 'private-body'.repeat(24000) }),
  ]
  for (const response of responses) {
    globalThis.fetch = async (_url, init) => { assert.equal(init?.redirect, 'error'); return response }
    const result = await worker.request('accounts.preview', draft)
    assert('error' in result); assert(!JSON.stringify([result, worker.logs]).includes('private-body'))
  }
  await worker.deactivate()
})

test('bounds initialization, extraction and memory, suppresses exception text and recovers', async () => {
  const worker = await mountWorker(main)
  globalThis.fetch = async () => Response.json({})
  for (const script of ['while(true){}', fixture(get, 'while(true){}'), fixture(get, 'return Promise.resolve({})'), fixture(get, "return {extra:'x'.repeat(32*1024*1024)}"), fixture(get, "throw new Error('private-payload')")]) {
    const result = await worker.request('accounts.preview', { ...draft, script })
    assert('error' in result); assert(!JSON.stringify([result,worker.logs]).includes('private-payload'))
  }
  const ok = await worker.request('accounts.preview', { ...draft, script: fixture(get, 'return {used:0,total:1,unit:"USD"}') })
  assert('footer' in ok); assert.equal(ok.footer, 'pp $0.00/$1.00')
  await worker.deactivate()
})

test('honors configured request timeout, per-account timers and manual refresh at zero', async () => {
  const timers = new Map<number, () => Promise<unknown>>()
  globalThis.setInterval = ((cb: () => Promise<unknown>, ms: number) => { timers.set(ms, cb); return ms }) as typeof setInterval
  const rows: Account[] = [0, 2, 5].map((refreshMinutes, i) => ({ id: 'r' + i, name: 'r' + i, slot: i+1, provider: 'script', baseUrl: `https://r${i}.invalid`, script: sub2apiScript, template: weekTemplate, refreshMinutes }))
  const host = mockHost({ storage: { accounts: rows }, secrets: Object.fromEntries(rows.map(a => [a.id, JSON.stringify({ baseUrl: a.baseUrl, key: draft.key })])) })
  const urls: string[] = []
  globalThis.fetch = async url => { urls.push(String(url)); return Response.json({ subscription: { weekly_usage_usd: 0, weekly_limit_usd: 5 } }) }
  const worker = await mountWorker(main, { host })
  await Promise.all([worker.command('refresh.2'), worker.command('refresh.3')])
  assert.equal(urls.length, 2); assert.deepEqual([...timers.keys()], [120000, 300000])
  await timers.get(120000)!(); assert.equal(urls.at(-1), 'https://r1.invalid/v1/usage')
  await worker.command('refresh.1'); assert.equal(urls.at(-1), 'https://r0.invalid/v1/usage')
  const [manual] = await worker.request('accounts.list')
  await worker.request('accounts.save', { ...manual, timeoutSeconds: 1 })
  const updatedStatus = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
  const lastUpdate = updatedStatus.tooltip.match(/更新于 (.+) · 点击刷新/)?.[1]
  assert(lastUpdate)
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    const hold = setTimeout(() => reject(new Error('timer did not fire')), 2500)
    init!.signal!.addEventListener('abort', () => { clearTimeout(hold); reject(init!.signal!.reason) }, { once: true })
  })
  const start = Date.now()
  await worker.command('refresh.1')
  assert(Date.now() - start < 2400)
  const stale = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string; tooltip: string }
  assert.equal(stale.text, 'r0 $0.00/$5.00 · 刷新失败')
  assert.equal(stale.tone, 'warning')
  assert.equal(stale.tooltip, `r0 · 上次成功于 ${lastUpdate} · 本次刷新失败：请求超时 · 点击刷新`)
  globalThis.fetch = async () => Response.json({ subscription: { weekly_usage_usd: 1, weekly_limit_usd: 5 } })
  await worker.command('refresh.1')
  const recovered = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string; tooltip: string }
  assert.equal(recovered.text, 'r0 $1.00/$5.00')
  assert.equal(recovered.tone, 'neutral')
  assert.match(recovered.tooltip, /^r0 · 更新于 .+ · 点击刷新$/)
  await worker.deactivate()
})
