import { defaultTimeout, type Account, type Usage } from './protocol.ts'
import { queryUsage } from './usage.ts'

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

export type Reading = { text: string; fields?: Usage; detail: string; tone: 'neutral' | 'warning' }
export const loading: Reading = { text: '…', detail: '正在查询', tone: 'neutral' }
export function unavailable(detail: string): Reading {
  return { text: '不可用', detail, tone: 'warning' }
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', useGrouping: false })

function amountOf(raw: unknown): number {
  if (typeof raw === 'number') return raw
  return typeof raw === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) ? Number(raw) : NaN
}

function updated(text: string, key: string): Reading {
  if (text.includes(key)) return unavailable('响应含有密钥回显')
  return { text, detail: `更新于 ${new Date().toLocaleTimeString()}`, tone: 'neutral' }
}

export async function queryBalance(account: Account, key: string): Promise<Reading> {
  if (account.provider === 'script') return queryUsage(account, key)
  const deepseek = account.provider === 'deepseek'
  const endpoint = account.baseUrl + (deepseek ? '/user/balance' : '/v1/usage')
  try {
    const response = await fetch(endpoint, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout((account.timeoutSeconds ?? defaultTimeout) * 1000), redirect: 'error'
    })
    if (!response.ok) return unavailable(`HTTP ${response.status}`)
    const body = await response.json()
    const quota = !deepseek && (body?.mode === 'quota_limited' || body?.mode === undefined) ? body?.quota : undefined
    if (typeof quota?.unit === 'string' && quota.unit.toUpperCase() === 'USD') {
      const used = amountOf(quota.used)
      const limit = amountOf(quota.limit)
      if (Number.isFinite(used) && used >= 0 && Number.isFinite(limit) && limit > 0) {
        return updated(`${dollars.format(used)}/${dollars.format(limit)}`, key)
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
    if (!deepseek && currency === 'USD') return updated(dollars.format(amount), key)
    const text = `${amount.toLocaleString('zh-CN', { maximumFractionDigits: 8 })} ${currency}`
    return updated(text, key)
  } catch {
    return unavailable('请求失败，请检查地址、网络和密钥')
  }
}
