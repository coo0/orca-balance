import type { OrcaWorkerApi } from 'orca/worker'
import { defaultRefresh, defaultTimeout, slots, upgradeUsagePreset, usageFields, type Account, type Preview, type Result, type SaveAccount } from './protocol.ts'
import { loading, normalizeBase, queryBalance, unavailable, type Reading } from './balance.ts'
import { footer, queryUsage, statusLine } from './usage.ts'

const timers = new Map<number, ReturnType<typeof setInterval>>()
export function deactivate() {
  for (const timer of timers.values()) clearInterval(timer)
  timers.clear()
}
export default async function activate(orca: OrcaWorkerApi) {
  const stored = await orca.storage.get('accounts')
  let accounts: Account[] = Array.isArray(stored) ? (stored as Account[]).map(upgradeUsagePreset) : []
  const readings = new Map<number, Reading>()
  const lastSuccess = new Map<number, Reading>()
  const pending = new WeakMap<Account, Promise<void>>()
  let edits = Promise.resolve()

  function draw(slot: number) {
    const id = `balance-${slot}`
    const account = accounts.find(a => a.slot === slot)
    const reading: Reading = readings.get(slot) ?? (account?.refreshMinutes === 0 && !pending.has(account)
      ? { text: '待查询', detail: '自动刷新已关闭', tone: 'neutral' } : loading)
    const suffix = reading.stale ? ' · 刷新失败' : ''
    const item = account ? {
      id, visible: true, text: statusLine(footer(account, reading), 64 - suffix.length) + suffix, tone: reading.tone,
      tooltip: statusLine(`${account.name} · ${reading.detail} · 点击刷新`, 256)
    } : { id, visible: false }
    // Status updates can be refused while the desktop is unavailable. Retry on the next tick.
    return orca.host.call('statusBar.update', item).catch(() => {})
  }

  async function storedKey(account: Account): Promise<string | undefined> {
    const secret = await orca.secrets.get(account.id)
    const credential = secret && JSON.parse(secret)
    return credential?.baseUrl === account.baseUrl ? credential.key : undefined
  }

  async function poll(account: Account) {
    let reading: Reading
    try {
      const key = await storedKey(account)
      if (!accounts.includes(account)) return
      reading = !key ? unavailable('请重新输入 API Key')
        : await (account.provider === 'script' ? queryUsage(account, key) : queryBalance(account, key))
    } catch {
      reading = unavailable('无法读取账号密钥')
    }
    if (!accounts.includes(account)) return
    const { slot } = account
    if (reading.updatedAt) lastSuccess.set(slot, reading)
    if (reading.retryable) {
      const previous = lastSuccess.get(slot)
      const failure = `本次刷新失败：${reading.detail}`
      reading = previous ? {
        ...previous, stale: true, tone: 'warning',
        detail: `上次成功于 ${previous.updatedAt} · ${failure}${previous.warning ? ` · ${previous.warning}` : ''}`
      } : { ...reading, detail: failure }
    }
    readings.set(slot, reading)
    await draw(slot)
  }

  function refresh(account: Account) {
    const active = pending.get(account)
    if (active) return active
    const request = poll(account).finally(() => pending.delete(account))
    pending.set(account, request)
    return request
  }

  function refreshSlot(slot: number) {
    const account = accounts.find(a => a.slot === slot)
    return account ? refresh(account) : draw(slot)
  }

  function schedule() {
    const periods = new Set(accounts.map(a => a.refreshMinutes ?? defaultRefresh))
    for (const [period, timer] of timers) {
      if (!periods.has(period)) { clearInterval(timer); timers.delete(period) }
    }
    for (const period of periods) {
      if (!period || timers.has(period)) continue
      const timer = setInterval(() => Promise.allSettled(accounts
        .filter(a => (a.refreshMinutes ?? defaultRefresh) === period).map(refresh)), period * 60_000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      timers.set(period, timer)
    }
  }
  // All panels share these records. Serialize edits, but let providers answer independently.
  function edit(operation: () => Promise<Result>): Promise<Result> {
    const result = edits.then(operation).catch(() => ({ error: '保存失败，请检查 Orca 密钥存储后重试。' }))
    edits = result.then(() => {})
    return result
  }

  async function commit(next: Account[], id: string, secret?: string | null, resetSlot?: number) {
    let previous: string | null = null
    if (secret !== undefined) {
      previous = await orca.secrets.get(id)
      if (secret === null) await orca.secrets.delete(id)
      else await orca.secrets.set(id, secret)
    }
    try {
      await orca.storage.set('accounts', next)
    } catch (error) {
      if (secret !== undefined) {
        if (previous === null) await orca.secrets.delete(id)
        else await orca.secrets.set(id, previous)
      }
      throw error
    }
    accounts = next
    if (resetSlot !== undefined) {
      readings.delete(resetSlot)
      lastSuccess.delete(resetSlot)
    }
    orca.panels.post('accounts.changed', accounts)
    schedule()
  }

  function draft(input: SaveAccount): { account: Account; key?: string; prior?: Account } | { error: string } {
    const prior = accounts.find(a => a.id === input.id)
    if (input.id && !prior) return { error: '账号已被删除。' }
    const slot = prior?.slot ?? slots.find(n => !accounts.some(a => a.slot === n))
    if (!slot) return { error: '最多可添加 8 个账号。' }
    const name = input.name.trim()
    if (!name || name.length > 32 || /[\u0000-\u001f]/.test(name)) return { error: '请输入 1 至 32 个字符的显示名。' }
    const provider = input.provider
    if (!['deepseek', 'gateway', 'script'].includes(provider)) return { error: '请选择供应商类型。' }
    const baseUrl = normalizeBase(input.baseUrl, provider !== 'script')
    if (!baseUrl) return { error: '请输入 HTTPS 基础地址，移除登录信息、查询参数和片段。' }
    const key = input.key?.trim().replace(/^Bearer\s+/i, '')
    if (!key && prior?.baseUrl !== baseUrl) return { error: '新增账号或更换地址时，请输入 API Key。' }
    if (key && /\s/.test(key)) return { error: 'API Key 含有空白字符。' }
    const timeout = input.timeoutSeconds ?? defaultTimeout
    const period = input.refreshMinutes ?? defaultRefresh
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 90) return { error: 'HTTP 超时须为 1 至 90 秒的整数。' }
    if (!Number.isInteger(period) || period < 0 || period > 1440) return { error: '自动刷新间隔须为 0 至 1440 分钟的整数。' }
    const account: Account = { id: prior?.id ?? crypto.randomUUID(), slot, provider, name, baseUrl }
    if (timeout !== defaultTimeout) account.timeoutSeconds = timeout
    if (period !== defaultRefresh) account.refreshMinutes = period
    if (provider === 'script') {
      if (!input.script?.trim() || input.script.length > 8192) return { error: '请填写 8192 字以内的用量脚本。' }
      const template = input.template?.trim()
      if (!template || template.length > 160 || /[\u0000-\u001f]/.test(template)) return { error: '请填写 160 字以内的单行底栏模板。' }
      if (/[{}]/.test(template.replace(/{{(\w+)}}/g, (all, field) => ['name', ...usageFields].includes(field) ? '' : all))) return { error: '底栏模板含有未知字段或不完整的占位符。' }
      account.script = input.script
      account.template = template
    }
    return { account: upgradeUsagePreset(account), key, prior }
  }

  async function save(input: SaveAccount): Promise<Result> {
    const data = draft(input)
    if ('error' in data) return data
    const { account, key, prior } = data
    const { id, slot, provider, baseUrl } = account
    const secret = key || (prior ? await storedKey(prior) : undefined)
    if (secret && [account.script, account.template, account.name, baseUrl].some(s => s?.includes(secret))) return { error: '公开配置中含有 API Key，请用 {{apiKey}} 占位符。' }
    const next = [...accounts.filter(a => a.id !== id), account].sort((a, b) => a.slot - b.slot)
    const queryChanged = key || provider !== prior?.provider || baseUrl !== prior?.baseUrl || account.script !== prior?.script
    await commit(next, id, key ? JSON.stringify({ baseUrl, key }) : undefined, queryChanged ? slot : undefined)
    await draw(slot)
    if (account.refreshMinutes !== 0 && (queryChanged || !readings.has(slot) || account.timeoutSeconds !== prior?.timeoutSeconds || (prior && pending.has(prior)))) void refresh(account)
    return { accounts }
  }

  orca.panels.handle('accounts.preview', async (input): Promise<Preview> => {
    try {
      const data = draft(input)
      if ('error' in data) return data
      const { account, prior } = data
      const key = data.key || (prior && await storedKey(prior))
      if (!key) return { error: '请重新输入 API Key。' }
      if ([account.script, account.template, account.name, account.baseUrl].some(s => s?.includes(key))) return { error: '公开配置中含有 API Key，请用 {{apiKey}} 占位符。' }
      const reading = await (account.provider === 'script' ? queryUsage(account, key) : queryBalance(account, key))
      if (!reading.updatedAt && reading.tone === 'warning' && !reading.fields) return { error: reading.detail }
      return { ...(reading.fields && { fields: reading.fields }), footer: footer(account, reading), detail: reading.detail }
    } catch { return { error: '试查失败，请检查草稿和密钥。' } }
  })
  orca.panels.handle('accounts.list', () => accounts)
  orca.panels.handle('accounts.save', input => edit(() => save(input)))
  orca.panels.handle('accounts.remove', ({ id }) => edit(async () => {
    const prior = accounts.find(a => a.id === id)
    if (prior) {
      await commit(accounts.filter(a => a.id !== id), id, null, prior.slot)
      await draw(prior.slot)
    }
    return { accounts }
  }))
  for (const slot of slots) orca.commands.register(`refresh.${slot}`, async () => { await refreshSlot(slot) })
  await Promise.all(slots.map(draw))
  for (const account of accounts) if ((account.refreshMinutes ?? defaultRefresh) > 0) void refresh(account)
  schedule()
}
