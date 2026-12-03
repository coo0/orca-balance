import { defaultTimeout, type Account, type Usage } from './protocol.ts'

export function normalizeBase(input: string, stripVersion = true): string | null {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
    const path = url.pathname.replace(/\/+$/, '')
    return url.origin + (stripVersion ? path.replace(/\/v1$/i, '') : path)
  } catch {
    return null
  }
}

export type Reading = {
  text: string; fields?: Usage; detail: string; tone: 'neutral' | 'warning'
  updatedAt?: string; warning?: string; retryable?: boolean; stale?: boolean
}
export const loading: Reading = { text: '…', detail: '正在查询', tone: 'neutral' }
export function unavailable(detail: string, retryable = false): Reading {
  return { text: '不可用', detail, tone: 'warning', retryable }
}

export function updated(value: Pick<Reading, 'text' | 'fields'>, warning?: string): Reading {
  const updatedAt = new Date().toLocaleString('zh-CN', { hour12: false })
  return { ...value, updatedAt, warning, detail: warning ? `${warning} · 更新于 ${updatedAt}` : `更新于 ${updatedAt}`, tone: warning ? 'warning' : 'neutral' }
}

export class RequestError extends Error {
  constructor(signal: AbortSignal) {
    super(signal.aborted ? '请求超时' : '网络请求失败')
  }
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', useGrouping: false })

function amountOf(raw: unknown): number {
  if (typeof raw === 'number') return raw
  return typeof raw === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) ? Number(raw) : NaN
}

function balanceReading(text: string, key: string, warning?: string): Reading {
  if (text.includes(key)) return unavailable('响应含有密钥回显')
  return updated({ text: warning ? `${text} · ${warning}` : text }, warning)
}

export async function queryBalance(account: Account, key: string): Promise<Reading> {
  const deepseek = account.provider === 'deepseek'
  const endpoint = account.baseUrl + (deepseek ? '/user/balance' : '/v1/usage')
  const signal = AbortSignal.timeout((account.timeoutSeconds ?? defaultTimeout) * 1000)
  try {
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal, redirect: 'error'
    })
    if (!response.ok) return unavailable(`HTTP ${response.status}`)
    const body = JSON.parse(await response.text())
    const quota = !deepseek && (body?.mode === 'quota_limited' || body?.mode === undefined) ? body?.quota : undefined
    if (typeof quota?.unit === 'string' && quota.unit.toUpperCase() === 'USD') {
      const used = amountOf(quota.used)
      const limit = amountOf(quota.limit)
      if (Number.isFinite(used) && used >= 0 && Number.isFinite(limit) && limit > 0) {
        return balanceReading(`${dollars.format(used)}/${dollars.format(limit)}`, key)
      }
    }

    const rows = Array.isArray(body?.balance_infos) ? body.balance_infos : []
    const row = rows.find((item: { currency?: unknown } | null) => String(item?.currency).toUpperCase() === 'CNY') ?? rows[0]
    const amount = amountOf(deepseek ? row?.total_balance : body?.remaining)
    if (!Number.isFinite(amount)) return unavailable('响应缺少有效余额')
    const unit = deepseek ? row?.currency ?? 'CNY' : body?.unit ?? 'USD'
    if (typeof unit !== 'string' || !/^[\p{L}\p{N}_%-]{1,16}$/u.test(unit)) return unavailable('响应的单位无效')
    if (unit.includes(key)) return unavailable('响应含有密钥回显')
    const currency = unit.toUpperCase()
    if (!deepseek && currency === 'USD') return balanceReading(dollars.format(amount), key)
    const text = `${amount.toLocaleString('zh-CN', { minimumFractionDigits: deepseek ? 2 : 0, maximumFractionDigits: 8 })} ${currency}`
    return balanceReading(text, key, deepseek && body.is_available === false ? '账户不可用' : undefined)
  } catch (error) {
    if (error instanceof SyntaxError) return unavailable('响应格式无效')
    return unavailable(new RequestError(signal).message, true)
  }
}
