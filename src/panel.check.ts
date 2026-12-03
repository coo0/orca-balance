import { defineCheck } from 'orca/testing'
import { sub2apiScript, weekTemplate } from './protocol'

export default defineCheck({
  empty: {},
  configured: { storage: { accounts: [
    { id: 'example', slot: 2, name: '开发账号', provider: 'gateway', baseUrl: 'https://gateway.invalid' },
    { id: 'weekly', slot: 3, name: '周用量', provider: 'script', baseUrl: 'https://usage.invalid', script: sub2apiScript, template: weekTemplate, refreshMinutes: 0 }
  ] } }
})
