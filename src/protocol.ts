export const slots = [1, 2, 3, 4, 5, 6, 7, 8] as const
export const defaultTimeout = 5
export const defaultRefresh = 5
export const usageFields = ['isValid', 'invalidMessage', 'remaining', 'unit', 'planName', 'total', 'used', 'extra'] as const
export type Usage = { isValid?: boolean; invalidMessage?: string; remaining?: number; unit?: string; planName?: string; total?: number; used?: number; extra?: string }
export const weekTemplate = '{{name}} {{used}}/{{total}}'
export const remainingTemplate = '{{name}} {{remaining}}'
const legacySub2apiScript = `({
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
export const sub2apiScript = legacySub2apiScript.replace('    const week = response.subscription', `    const week = response?.subscription
    if (week?.weekly_usage_usd == null && week?.weekly_limit_usd == null) {
      return { isValid: false, invalidMessage: "接口未返回周额度" }
    }`)
export type Account = {
  id: string; slot: number; name: string; provider: 'deepseek' | 'gateway' | 'script'; baseUrl: string
  script?: string; template?: string; timeoutSeconds?: number; refreshMinutes?: number
}
export function upgradeUsagePreset(account: Account): Account {
  return account.provider === 'script' && account.script === legacySub2apiScript ? { ...account, script: sub2apiScript } : account
}
export type SaveAccount = Omit<Account, 'id' | 'slot'> & { id?: string; key?: string }
export type Result = { accounts: Account[] } | { error: string }
export type Preview = { fields?: Usage; footer: string; detail: string } | { error: string }

declare module 'orca' {
  interface PluginRequests {
    'accounts.list': { output: Account[] }
    'accounts.save': { input: SaveAccount; output: Result }
    'accounts.preview': { input: SaveAccount; output: Preview }
    'accounts.remove': { input: { id: string }; output: Result }
  }
  interface PluginPanelEvents {
    'accounts.changed': Account[]
  }
}
