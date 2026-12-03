import { loadEngine } from '../vendor/quickjs.mjs'

let engine

// Only primitive JSON strings cross the Wasm boundary. Never inspect a guest exception
// from Node: reading its properties could run another getter or expose response data.
export async function runUsageScript(source, request) {
  engine ??= loadEngine()
  const runtime = (await engine).newRuntime()
  runtime.setMemoryLimit(8 * 1024 * 1024)
  runtime.setMaxStackSize(256 * 1024)
  let deadline = performance.now() + 150
  runtime.setInterruptHandler(() => performance.now() >= deadline)
  const context = runtime.newContext()
  const handles = []
  function keep(result) {
    if (result.error) {
      result.error.dispose()
      throw new Error('用量脚本异常或超出资源限制')
    }
    handles.push(result.value)
    return result.value
  }
  const evaluate = code => keep(context.evalCode(code, 'usage.js', { type: 'global' }))
  function callJson(fn, ...args) {
    const value = keep(context.callFunction(fn, context.undefined, ...args))
    if (context.typeof(value) !== 'string') throw new Error('脚本返回格式无效')
    return JSON.parse(context.getString(value))
  }
  try {
    // Capture JSON intrinsics before user code runs. Limit serialized output inside Wasm.
    const prepare = evaluate(`((stringify) => config => {
      if (typeof config?.extractor !== 'function') throw 0
      const text = stringify(config.request)
      if (typeof text !== 'string' || text.length > 16384) throw 0
      return text
    })(JSON.stringify)`)
    const extract = evaluate(`((parse, stringify) => (config, response) => {
      const result = config.extractor(parse(response))
      if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.then === 'function') throw 0
      const text = stringify(result, ['isValid','invalidMessage','remaining','unit','planName','total','used','extra'])
      if (typeof text !== 'string' || text.length > 4096) throw 0
      return text
    })(JSON.parse, JSON.stringify)`)
    const config = evaluate(source)
    const descriptor = callJson(prepare, config)
    const response = await request(descriptor)
    deadline = performance.now() + 150
    const payload = context.newString(response)
    handles.push(payload)
    return callJson(extract, config, payload)
  } finally {
    for (const handle of handles.reverse()) handle.dispose()
    context.dispose()
    runtime.dispose()
  }
}
