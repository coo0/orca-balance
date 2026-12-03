import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { remainingTemplate, sub2apiScript, weekTemplate, type Account, type SaveAccount } from './protocol'

test('creates, renames and deletes an account with a masked write-only key field', async () => {
  let rows: Account[] = []
  const saves: SaveAccount[] = []
  const host = mockHost({ requests: {
    'accounts.list': () => rows,
    'accounts.save': input => {
      saves.push(input)
      rows = [{ id: 'example', slot: 1, name: input.name, provider: input.provider, baseUrl: input.baseUrl }]
      return { accounts: rows }
    },
    'accounts.remove': ({ id }) => ({ accounts: rows = rows.filter(row => row.id !== id) })
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '添加账号' })
  await view.type({ label: '状态栏显示名' }, '团队账号')
  await view.select({ label: '供应商类型' }, 'gateway')
  await view.type({ label: 'API 基础地址' }, 'https://example.invalid')
  assert.equal(view.find({ label: 'API Key' })?.props.type, 'password')
  await view.type({ label: 'API Key' }, 'mock-panel-key')
  assert(!JSON.stringify(view.persisted).includes('mock-panel-key'))
  await view.press({ text: '保存' })
  assert.deepEqual(saves[0], { name: '团队账号', provider: 'gateway', baseUrl: 'https://example.invalid', key: 'mock-panel-key' })
  await view.press({ label: '团队账号' })
  assert.equal(view.valueOf({ label: 'API Key' }), '')
  await view.type({ label: '状态栏显示名' }, '第二项目', { replace: true })
  await view.press({ text: '保存' })
  assert.deepEqual(saves[1], { id: 'example', name: '第二项目', provider: 'gateway', baseUrl: 'https://example.invalid' })
  await view.press({ label: '第二项目' })
  await view.press({ text: '删除账号' })
  await view.press({ text: '确认删除账号' })
  assert.deepEqual(rows, [])
  assert.equal(view.find({ label: '第二项目' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('edits the weekly preset, previews new drafts and saves only on an explicit press', async () => {
  const queries: SaveAccount[] = [], saves: SaveAccount[] = []
  const host = mockHost({ requests: {
    'accounts.list': () => [],
    'accounts.preview': input => {
      queries.push(input)
      return { fields: { used: 0, total: 500, unit: 'USD' }, footer: input.template === weekTemplate ? '测试 $0.00/$500.00' : '测试 $500.00', detail: '已查询' }
    },
    'accounts.save': input => { saves.push(input); return { accounts: [] } }
  } })
  const view = await mount(panel, { host })
  await view.press({ text: '添加账号' })
  await view.select({ label: '供应商类型' }, 'script')
  assert.equal(view.valueOf({ label: '用量脚本' }), sub2apiScript)
  await view.type({ label: '状态栏显示名' }, '测试')
  await view.type({ label: 'API 基础地址' }, 'https://example.invalid')
  await view.type({ label: 'API Key' }, 'example-temporary')
  await view.type({ label: '自动刷新（分钟，0 关闭）' }, '0', { replace: true })
  await view.type({ label: 'HTTP 超时（秒）' }, '9', { replace: true })
  await view.press({ text: '试查草稿' })
  assert(view.find({ text: '测试 $0.00/$500.00' }))
  assert.equal(queries[0].timeoutSeconds, 9); assert.equal(queries[0].refreshMinutes, 0)
  await view.press({ text: '剩余额度' })
  assert.equal(view.find({ text: '底栏预览' }), null)
  await view.type({ label: '用量脚本' }, sub2apiScript.replace('GET', 'POST'), { replace: true })
  await view.press({ text: '试查草稿' })
  assert.equal(queries[1].template, remainingTemplate); assert.match(queries[1].script!, /POST/)
  assert(view.find({ text: '测试 $500.00' })); assert.deepEqual(saves, [])
  await view.press({ text: '保存' }); assert.deepEqual(saves, [queries[1]])
  assert.deepEqual(view.errors, []); assert.deepEqual(view.refusals, []); assert.deepEqual(view.warnings, [])
  await view.unmount()
})
