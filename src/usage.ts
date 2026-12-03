import { defaultTimeout, sub2apiScript, usageFields, weekTemplate, type Account, type Usage } from './protocol.ts'
import { runUsageScript } from './sandbox.mjs'
import { RequestError, unavailable, updated, type Reading } from './balance.ts'

class UsageError extends Error {}
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', useGrouping: false })
const maxResponse = 256 * 1024
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Orca accepts 64 UTF-16 code units in a status label and 256 in its tooltip.
export function statusLine(value: string, maxLength: number): string {
  const line = value.replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
    .replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}]/gu, '')
  if (line.length <= maxLength) return line
  return line.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

export function footer(account: Account, reading: Reading): string {
  const fields = reading.fields
  if (reading.text || !fields) return statusLine(`${account.name} ${reading.text}`, 64)
  const text = (account.template ?? weekTemplate).replace(/{{(\w+)}}/g, (_, name: keyof Usage | 'name') => {
    if (name === 'name') return account.name
    const value = fields[name]
    if (value === undefined || value === '') return '—'
    if (typeof value === 'number' && (fields.unit?.toUpperCase() === 'USD' || fields.unit === '$')) return dollars.format(value)
    return String(value)
  })
  return statusLine(text, 64)
}

function extractFields(raw: unknown): Usage {
  if (!record(raw)) throw new UsageError('extractor 应返回一个对象')
  const fields: Usage = {}
  for (const field of usageFields) {
    const value = raw[field]
    if (value == null) continue
    if (field === 'used' || field === 'remaining' || field === 'total') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new UsageError(`${field} 应为有限数值`)
      fields[field] = value
    } else if (field === 'isValid') {
      if (typeof value !== 'boolean') throw new UsageError('isValid 应为布尔值')
      fields.isValid = value
    } else {
      if (typeof value !== 'string' || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) throw new UsageError(`${field} 应为 256 字以内的单行文本`)
      fields[field] = value
    }
  }
  return fields
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new UsageError(`HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new UsageError('响应为空')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = '', size = 0
  try {
    while (true) {
      const { value, done } = await reader.read().catch(() => { throw new RequestError(signal) })
      if (done) break
      size += value.byteLength
      if (size > maxResponse) throw new UsageError('响应超过 256 KiB')
      text += decoder.decode(value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// An endpoint may echo authentication or its incoming request. Remove such data before
// the guest sees a response, including escaped JSON string values and nested headers.
function sanitized(value: unknown, privateValues: string[], depth = 0): unknown {
  if (depth > 64) throw new UsageError('响应嵌套过深')
  const containsPrivate = (s: string) => privateValues.some(v => v && s.includes(v))
  if (Array.isArray(value)) return value.map(v => sanitized(v, privateValues, depth + 1))
  if (record(value)) {
    return Object.fromEntries(Object.entries(value).filter(([k]) =>
      !containsPrivate(k) && !/^(?:.*headers?|authorization|proxy-authorization|set-cookie|cookies?|(?:x[-_])?api[-_]?key|(?:access|refresh|id|auth|session)[-_]?token|token|password|(?:client[-_])?secret|credentials?)$/i.test(k)
    ).map(([k, v]) => [k, sanitized(v, privateValues, depth + 1)]))
  }
  if ((typeof value === 'string' || typeof value === 'number') && containsPrivate(String(value))) return '[已隐藏]'
  return value
}

async function send(account: Account, key: string, raw: unknown, privateValues: string[]): Promise<string> {
  if (!record(raw) || typeof raw.url !== 'string') throw new UsageError('request 缺少 url')
  const method = typeof raw.method === 'string' ? raw.method.toUpperCase() : raw.method
  if (method !== 'GET' && method !== 'POST') throw new UsageError('request.method 仅支持 GET 和 POST')
  const expand = (s: string, secret = key) => s.replace(/{{(baseUrl|apiKey)}}/g, (_, p) => p === 'baseUrl' ? account.baseUrl : secret)
  const target = new URL(expand(raw.url, encodeURIComponent(key)), account.baseUrl + '/')
  if (target.protocol !== 'https:' || target.origin !== new URL(account.baseUrl).origin || target.username || target.password || target.hash) {
    throw new UsageError('请求必须与 HTTPS 基础地址同源，且不能含登录信息或片段')
  }
  const headers = new Headers()
  if (raw.headers !== undefined) {
    if (!record(raw.headers)) throw new UsageError('headers 应为对象')
    if (Object.keys(raw.headers).length > 64) throw new UsageError('请求头超过 64 项')
    for (const [name, value] of Object.entries(raw.headers)) {
      if (typeof value !== 'string' || /^(host|:.*|connection|content-length|transfer-encoding|upgrade|expect|trailer|proxy-.*|forwarded|x-forwarded-.*)$/i.test(name)) throw new UsageError('请求头无效')
      const resolved = expand(value)
      headers.set(name, resolved)
      if (resolved) privateValues.push(resolved)
    }
  }
  let body: string | undefined
  if (raw.body != null) {
    if (method !== 'POST' || typeof raw.body !== 'string') throw new UsageError('仅 POST 支持字符串 body')
    body = expand(raw.body)
  }
  const signal = AbortSignal.timeout((account.timeoutSeconds ?? defaultTimeout) * 1000)
  const response = await fetch(target.href, { method, headers, body, signal, redirect: 'error', credentials: 'omit' })
    .catch(() => { throw new RequestError(signal) })
  return JSON.stringify(sanitized(await readResponse(response, signal), privateValues))
}

export async function queryUsage(account: Account, key: string): Promise<Reading> {
  try {
    const privateValues = [key, encodeURIComponent(key)]
    const raw = await runUsageScript(account.script!, async descriptor => {
      try { return await send(account, key, descriptor, privateValues) } catch (error) {
        if (error instanceof UsageError || error instanceof RequestError) throw error
        throw new UsageError('请求失败，请检查地址、响应格式、网络和超时设置')
      }
    })
    const fields = extractFields(sanitized(raw, privateValues))
    if (fields.isValid !== false) return updated({ fields, text: '' })
    const detail = fields.invalidMessage || '账号无效'
    return { fields, text: account.script === sub2apiScript ? detail : '', tone: 'warning', detail }
  } catch (error) {
    if (error instanceof RequestError) return unavailable(error.message, true)
    return unavailable(error instanceof UsageError ? error.message : '用量脚本异常、返回格式有误或超出资源限制')
  }
}
