import { atom, Button, Code, Input, List, ListItem, plugin, read, Row, Select, set, Stack, Text, Textarea, type PanelContext } from 'orca'
import { defaultRefresh, defaultTimeout, remainingTemplate, slots, sub2apiScript, weekTemplate, type Account, type Preview, type Result, type SaveAccount } from './protocol'

const accounts = atom<Account[] | null>(null)
const form = atom<Omit<SaveAccount, 'key'> | null>(null)
const timeoutInput = atom('')
const refreshInput = atom('')
const preview = atom<Exclude<Preview, { error: string }> | null>(null)
const busy = atom(false)
const error = atom('')
const confirmDelete = atom(false)
const officialUrl = 'https://api.deepseek.com'
const providers = [{ value: 'deepseek', label: 'DeepSeek' }, { value: 'gateway', label: '兼容网关' }, { value: 'script', label: '自定义用量脚本' }] as const
// Uncontrolled password input. Never load a saved key into the form or its render tree.
let enteredKey = ''

function clearPreview() { set(preview, null); set(error, '') }
function change(patch: Partial<SaveAccount>) {
  const draft = read(form)
  if (draft) set(form, { ...draft, ...patch })
  clearPreview()
}
function openForm(account?: Account) {
  enteredKey = ''
  clearPreview()
  set(confirmDelete, false)
  set(timeoutInput, String(account?.timeoutSeconds ?? defaultTimeout))
  set(refreshInput, String(account?.refreshMinutes ?? defaultRefresh))
  if (account) {
    const { slot, ...draft } = account
    set(form, draft)
  } else set(form, { name: '', provider: 'deepseek', baseUrl: officialUrl })
}
function closeForm() {
  enteredKey = ''
  set(form, null)
  clearPreview()
  set(confirmDelete, false)
}

async function submit(action: 'save' | 'preview' | 'remove') {
  const draft = read(form)
  if (!draft || read(busy)) return
  set(busy, true)
  clearPreview()
  try {
    let result: Result
    if (action === 'remove' && draft.id) result = await plugin.request('accounts.remove', { id: draft.id })
    else {
      if (![read(timeoutInput), read(refreshInput)].every(s => /^\d+$/.test(s))) {
        set(error, '超时和刷新间隔须填写整数。')
        return
      }
      const input: SaveAccount = { ...draft, ...(enteredKey && { key: enteredKey }) }
      const timeout = Number(read(timeoutInput)), refresh = Number(read(refreshInput))
      if (timeout !== defaultTimeout || draft.timeoutSeconds !== undefined) input.timeoutSeconds = timeout
      if (refresh !== defaultRefresh || draft.refreshMinutes !== undefined) input.refreshMinutes = refresh
      if (action === 'preview') {
        const sample = await plugin.request('accounts.preview', input, { timeoutMs: 95000 })
        if ('error' in sample) set(error, sample.error)
        else set(preview, sample)
        return
      }
      result = await plugin.request('accounts.save', input)
    }
    if ('error' in result) set(error, result.error)
    else { set(accounts, result.accounts); closeForm() }
  } catch { set(error, '无法连接余额插件，请重试。') }
  finally { set(busy, false) }
}

function load() {
  set(error, '')
  return plugin.request('accounts.list').then(rows => set(accounts, rows), () => set(error, '无法读取账号列表。'))
}
export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('accounts.changed', rows => set(accounts, rows)))
  void load()
  return () => { enteredKey = '' }
}

export default function Panel() {
  const draft = read(form)
  const rows = read(accounts)
  const message = read(error)
  const sample = read(preview)
  const disabled = read(busy)
  if (!draft) return <Stack gap="md">
    {rows?.length ? <List label="余额账号">{rows.map(a => <ListItem key={a.id} title={a.name}
      description={providers.find(p => p.value === a.provider)?.label} icon="edit" onPress={() => openForm(a)} />)}</List>
      : <Text muted>{rows ? '添加账号后，余额会显示在状态栏。' : message || '正在读取账号…'}</Text>}
    {rows ? <Button icon="add" disabled={rows.length >= slots.length} onPress={() => openForm()}>添加账号</Button>
      : message ? <Button onPress={load}>重试</Button> : null}
  </Stack>
  return <Stack gap="md">
    <Input label="状态栏显示名" maxLength={32} value={draft.name} disabled={disabled} onChange={name => change({ name })} />
    <Select label="供应商类型" value={draft.provider} disabled={disabled} options={providers}
      onChange={value => {
        const provider = providers.find(p => p.value === value)!.value
        const baseUrl = provider === 'deepseek' ? draft.baseUrl || officialUrl : draft.baseUrl === officialUrl ? '' : draft.baseUrl
        change({ provider, baseUrl, ...(provider === 'script' && { script: draft.script ?? sub2apiScript, template: draft.template ?? weekTemplate }) })
      }} />
    <Input label="API 基础地址" value={draft.baseUrl} placeholder="https://…" disabled={disabled} onChange={baseUrl => change({ baseUrl })} />
    <Input label="API Key" type="password" placeholder={draft.id ? '留空沿用当前密钥，更换地址请重新输入' : '输入账号密钥'}
      disabled={disabled} onChange={value => { enteredKey = value; clearPreview() }} />
    {draft.provider === 'script' ? <Stack gap="sm">
      <Button disabled={disabled} variant="ghost" onPress={() => change({ script: sub2apiScript })}>载入 Sub2API 周用量预设</Button>
      <Textarea label="用量脚本" value={draft.script} rows={12} maxLength={8192} disabled={disabled} onChange={script => change({ script })} />
      <Input label="底栏模板" value={draft.template} maxLength={160} disabled={disabled} onChange={template => change({ template })} />
      <Row gap="sm"><Button disabled={disabled} variant="ghost" onPress={() => change({ template: weekTemplate })}>已用 / 总额</Button>
        <Button disabled={disabled} variant="ghost" onPress={() => change({ template: remainingTemplate })}>剩余额度</Button></Row>
    </Stack> : null}
    <Input label="HTTP 超时（秒）" value={read(timeoutInput)} disabled={disabled} onChange={v => { set(timeoutInput, v); clearPreview() }} />
    <Input label="自动刷新（分钟，0 关闭）" value={read(refreshInput)} disabled={disabled} onChange={v => { set(refreshInput, v); clearPreview() }} />
    <Button disabled={disabled} icon="play" onPress={() => submit('preview')}>试查草稿</Button>
    {sample ? <Stack gap="sm">
      {sample.fields ? <Stack gap="xs"><Text>提取结果</Text><Code block>{JSON.stringify(sample.fields, null, 2)}</Code></Stack> : null}
      <Text>底栏预览</Text><Code>{sample.footer}</Code><Text muted>{sample.detail}</Text>
    </Stack> : null}
    {message ? <Text tone="danger">{message}</Text> : null}
    <Row gap="sm"><Button disabled={disabled} onPress={() => submit('save')}>保存</Button>
      <Button disabled={disabled} variant="ghost" onPress={closeForm}>取消</Button></Row>
    {draft.id ? <Button disabled={disabled} variant="ghost" tone="danger" icon="delete"
      onPress={() => read(confirmDelete) ? submit('remove') : set(confirmDelete, true)}>
      {read(confirmDelete) ? '确认删除账号' : '删除账号'}
    </Button> : null}
  </Stack>
}
