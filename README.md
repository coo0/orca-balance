# Orca 多账号余额

版本 0.2.1。最多可配置 8 个账号，每个账号占一个桌面状态栏位置。点击账号即可手动刷新，悬停可查看更新时间或错误原因。网络故障或超时时，底栏保留该账号上次成功的读数并标记「刷新失败」，悬停可查看上次成功时间和本次失败原因。更换密钥、供应商或查询地址会清除旧读数。已有的 `pp` 账号会继续使用保存的模式，切换到自定义脚本需要在面板中明确选择并保存。

## 配置和试查

在右侧栏打开「余额账号」，选择「添加账号」或选择已有账号。每个账号可单独设置 HTTP 超时（1–90 秒，默认 5 秒）和自动刷新间隔（0–1440 分钟，默认 5 分钟）。设置为 `0` 后，只在点击底栏或按「试查草稿」时请求。编辑已有账号时密钥框为空，留空沿用同一基础地址的现有密钥，更换地址需重新输入。删除账号会一并删除其密钥。

选择「自定义用量脚本」可编辑请求和提取函数。按「试查草稿」会向草稿指定的接口发一次请求，并在面板中展示提取字段及最终底栏文字。可切换「已用 / 总额」「剩余额度」或直接修改底栏模板后再次试查。按「保存」才会写入账号和密钥，并将设置用于真实底栏。

### Sub2API 周用量

「载入 Sub2API 周用量预设」填入可编辑的脚本，使用 Bearer 认证查询当前站点根路径 `GET /v1/usage`。例如基础地址 `https://example.com/v1` 对应 `https://example.com/v1/usage`。如果服务部署在站点子路径，请在脚本中按实际接口修改 `url`。

预设使用 `subscription.weekly_usage_usd` 和 `subscription.weekly_limit_usd`。两个周字段都有值时，剩余额度等于本周上限减本周已用。假设本周已用为 `0`、上限为 `2203.98`，两种模板的结果如下。

| 底栏模板 | 显示 |
| --- | --- |
| `{{name}} {{used}}/{{total}}` | `pp $0.00/$2203.98` |
| `{{name}} {{remaining}}` | `pp $2203.98` |

美元值保留两位小数并省略千分位。单个周字段缺失时显示 `—`，两个周字段均缺失时提示「接口未返回周额度」，零值正常显示。预览和真实底栏都使用 Orca 的 64 个 UTF-16 码元限制，过长文字以 `…` 结尾，可在面板提取结果中查看完整字段。

### 自定义请求与字段

脚本格式参考 CC Switch，返回 `({ request, extractor })`。`request` 接受 `url`、`method`（`GET` 或 `POST`）、字符串键值的 `headers`，以及 POST 的可选字符串 `body`。相对路径会相对于基础地址解析，`/` 开头的路径从站点根目录解析。`{{baseUrl}}` 保留配置中的子路径并去除结尾斜杠。URL、请求头值和请求体中的占位符由可信 worker 在发送时替换。密钥请使用 `{{apiKey}}`。

```js
({
  request: {
    url: "{{baseUrl}}/billing/query",
    method: "POST",
    headers: {
      Authorization: "Bearer {{apiKey}}",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ period: "week" })
  },
  extractor(response) {
    return { used: response.used, total: response.limit, unit: "USD" }
  }
})
```

`extractor(response)` 同步返回一个对象，以下八个字段都可省略。底栏模板可引用 `{{name}}` 和表中任一字段。

| 字段 | 类型及用途 |
| --- | --- |
| `used`、`total`、`remaining` | 有限数值，分别表示已用、上限、剩余 |
| `unit` | 单位，如 `USD`、`CNY`、`%`。`USD` 和 `$` 启用美元格式 |
| `isValid` | 布尔值，`false` 将底栏置为警示色 |
| `invalidMessage` | 失效原因，悬停时可见 |
| `planName`、`extra` | 套餐名及补充文本 |

文本字段接受最多 256 个 UTF-16 码元的单行文本。脚本和模板保存在插件自己的存储中，API Key 单独保存在 Orca secrets 中。请求只允许配置的 HTTPS 基础地址同源，并拒绝重定向。worker 会在传入脚本前过滤响应中的凭证字段、请求头和已知密钥回显，预览只返回受支持的字段和底栏结果。

脚本运行在独立 QuickJS/Wasm 运行时中。每次查询的堆限额为 8 MiB、栈限额为 256 KiB，构造请求和提取响应分别有 150 毫秒的中断预算，HTTP 等待另按账号的超时处理。脚本只接触请求占位符和经过过滤的 JSON。自定义接口响应上限为 256 KiB。插件随附 `quickjs-emscripten-core` 和 `@jitl/quickjs-singlefile-mjs-release-sync` 0.32.0 的 ESM 文件及许可证，安装和运行均可直接使用插件目录。[第三方许可证](vendor/LICENSE) · [CC Switch 执行器](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/usage_script.rs) · [CC Switch 脚本面板](https://github.com/farion1231/cc-switch/blob/main/src/components/UsageScriptModal.tsx)

## 原有接口

| 类型 | GET 路径 | 显示值 |
| --- | --- | --- |
| DeepSeek | `/user/balance` | `balance_infos[].total_balance` 和 `currency`，优先 CNY，其次首行，例如 `开发团队 18.75 CNY`。账户不可用时仍显示接口返回的有效余额和「账户不可用」 |
| 兼容网关 | `/v1/usage` | `quota.unit` 为 `USD` 且 `quota.used`、`quota.limit` 有效时显示已用/上限。适用于 `mode` 为 `quota_limited` 或省略的响应 |
| 兼容网关余额 | `/v1/usage` | 取 `remaining`、`unit`，缺省单位为 USD。例如 `pp $2203.98` |

DeepSeek 默认基础地址为 `https://api.deepseek.com`。兼容网关地址可保留尾部 `/v1`，例如 `https://example.com/team/v1` 会查询 `https://example.com/team/v1/usage`。

## 本地安装和更新

在插件目录运行 `orca plugin inspect . --json` 可查看权限和内容指纹。插件使用 `trusted-worker`，Node worker 以当前系统用户身份运行。`storage:own` 用于账号配置，`secrets:own` 用于账号密钥。插件注册一个原生组件面板、8 个刷新命令和 8 个状态栏位置。

首次安装运行 `orca plugin install . --json`。如果之前从同一目录安装，运行 `orca plugin update local.pi-powerline-footer-balance --json` 可将本地副本更新至 0.2.1。如 Orca 返回 `approval_required`，核对权限并使用其返回的指纹。安装后通过右侧栏或 `orca plugin open local.pi-powerline-footer-balance --json` 打开面板。

## 验证

```sh
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
orca plugin check . --json
```

`test` 使用模拟主机、密钥和 HTTP 响应，并运行随插件提供的真实 QuickJS/Wasm 引擎。`check` 在隔离的测试主机上渲染面板。类型检查可先运行 `orca plugin types . --json`，再运行 `tsc -p .`。
