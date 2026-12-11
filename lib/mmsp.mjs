/**
 * MMSP 协议核心：请求构造、SSE 解析、事件翻译。
 *
 * 全部以纯函数实现（除 SSE 迭代器外没有 IO），便于单独测试：
 * - `buildMmspBody`：pi-ai `TranscriptContext` + 请求选项 → MMSP 请求体
 * - `createSseEventIterator`：字节流 → MMSP JSON 事件
 * - `createEventTranslator`：MMSP JSON 事件 → pi-ai `AssistantMessageEvent`
 *
 * 协议来自 `@prismshadow/mmsp` 0.5.13 的类型定义与 Penguin Go 网页端实际请求：
 *
 *   POST https://go.penguin.ooo/api/v1/stream
 *   { "model": "...", "messages": [...], "config": { ... } }
 *
 *   data: {"role":"assistant","event_type":"delta","content_items":[...],
 *          "usage_metadata":null,"finish_reason":null}
 *   data: {"role":"assistant","event_type":"stop","content_items":[],
 *          "usage_metadata":{...},"finish_reason":"stop"}
 *
 * @module dsh-penguin-connect/mmsp
 */

/** MMSP 输入内容项：文本。 */
const textDone = (text) => ({ type: 'text.done', text })

/** MMSP 输入内容项：图片（data URL 字符串）。 */
const imageUrlDone = (imageUrl) => ({ type: 'image_url.done', image_url: imageUrl })

/** MMSP 输入内容项：工具调用（arguments 是 JSON 字符串）。 */
const toolCallDone = (name, argsJson, id) => ({
  type: 'tool_call.done',
  name,
  arguments: argsJson,
  tool_call_id: id,
})

/** MMSP 输入内容项：工具结果。 */
const toolResultDone = (text, id, images) => ({
  type: 'tool_result.done',
  text,
  tool_call_id: id,
  ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
})

/** 把 pi-ai 的图片块换成 MMSP 的 data URL。 */
export function imageDataUrl(block) {
  return `data:${block.mimeType || 'image/png'};base64,${block.data}`
}

/** 消息内容统一成数组（pi-ai 的 user 内容可能是字符串）。 */
function blocksOf(content) {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : []
  return Array.isArray(content) ? content : []
}

/** 单个 pi-ai 内容块是否可转成 MMSP 项（未知类型直接丢弃）。 */
function contentBlocksToItems(blocks) {
  const items = []
  for (const block of blocksOf(blocks)) {
    switch (block?.type) {
      case 'text':
        if (typeof block.text === 'string' && block.text.length > 0) items.push(textDone(block.text))
        break
      case 'thinking':
        if (typeof block.thinking === 'string' && block.thinking.length > 0) {
          items.push({ type: 'thinking.done', thinking: block.thinking })
        }
        break
      case 'toolCall':
        items.push(toolCallDone(block.name, JSON.stringify(block.arguments ?? {}), block.id))
        break
      case 'image':
        items.push(imageUrlDone(imageDataUrl(block)))
        break
      default:
        break
    }
  }
  return items
}

/**
 * pi-ai 消息历史 → MMSP 消息 + system prompt。
 *
 * 规则：
 * - 开头的 system 消息合并进 `config.system_prompt`（MMSP 自带该字段）。
 * - 对话中途的 system 消息包成 `<system-reminder>` 的用户消息，与 pi-ai 对
 *   不支持 mid-conversation system 的兼容层一致。
 * - 连续的 toolResult 消息合并进一条 user 消息（MMSP 的 tool_result 内容项没有独立 role）。
 *
 * @param {readonly object[]} messages - pi-ai Message 数组（已按 normalize 顺序）。
 * @returns {{ messages: object[], systemPrompt: string | undefined }}
 */
export function toMmspMessages(messages) {
  const systemParts = []
  const out = []
  /** 正在累积 tool_result 的用户消息 items；遇到非 toolResult 消息时收束。 */
  let toolResultItems = null
  /** 是否已经出现历史（非开头 system）消息：决定中途 system 的处理方式。 */
  let historyStarted = false

  const flushToolResults = () => {
    if (toolResultItems === null) return
    out.push({ role: 'user', content_items: toolResultItems })
    toolResultItems = null
  }

  const systemText = (message) => contentBlocksToItems(message.content)
    .filter(item => item.type === 'text.done')
    .map(item => item.text)
    .join('')

  for (const message of messages ?? []) {
    switch (message?.role) {
      case 'system': {
        const text = systemText(message)
        if (text.length === 0) break
        if (!historyStarted) {
          systemParts.push(text)
        } else {
          // 中途 system：MMSP 上游不保证支持 mid-conversation system，转成提醒消息，
          // 与 pi-ai 对不支持该能力的协议的兼容层一致。
          flushToolResults()
          out.push({
            role: 'user',
            content_items: [textDone(`<system-reminder>\n${text.replaceAll('</system-reminder>', '<\\/system-reminder>')}\n</system-reminder>`)],
          })
        }
        break
      }
      case 'user': {
        historyStarted = true
        flushToolResults()
        const items = contentBlocksToItems(message.content)
        if (items.length > 0) out.push({ role: 'user', content_items: items })
        break
      }
      case 'assistant': {
        historyStarted = true
        flushToolResults()
        const items = contentBlocksToItems(message.content)
        if (items.length > 0) out.push({ role: 'assistant', content_items: items })
        break
      }
      case 'toolResult': {
        historyStarted = true
        if (toolResultItems === null) toolResultItems = []
        let text = ''
        const images = []
        for (const block of blocksOf(message.content)) {
          if (block?.type === 'text' && typeof block.text === 'string') text += block.text
          else if (block?.type === 'image') images.push(imageDataUrl(block))
        }
        toolResultItems.push(toolResultDone(text, message.toolCallId, images))
        break
      }
      default:
        break
    }
  }
  flushToolResults()
  return { messages: out, systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n') : undefined }
}

/** pi-ai thinking level → MMSP thinking level。`off` 显式关闭思考（发 none）；未请求时不发送。 */
export function toMmspThinking(level) {
  switch (level) {
    case undefined:
    case null:
      return undefined
    case 'off':
      return 'none'
    case 'minimal':
      return 'low'
    default:
      return level
  }
}

/** 工具 schema 里允许透给上游的关键字（Google function_declarations 的子集）。 */
const TOOL_SCHEMA_ALLOWED = new Set([
  'type',
  'description',
  'properties',
  'required',
  'items',
  'enum',
  'format',
  'nullable',
  'anyOf',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'pattern',
  'default',
  'propertyOrdering',
])

/**
 * 把 DSH/JSON-Schema 风格的工具参数净化成 Google function_declarations 能收的形状。
 *
 * 实测（2026-12-11，gemini-4-hydrogen）：`$defs` / `$ref` / `patternProperties` /
 * `deprecated` 会被 Google 侧直接 400：
 * `Invalid JSON payload received. Unknown name "…": Cannot find field.`
 * 这里做三件事：
 *   1. 把本地 `$ref`（`#/$defs/…`、`#/definitions/…`）内联（带循环保护）；
 *   2. `const` → `enum: [value]`，`oneOf` → `anyOf`（Google 只收 anyOf）；
 *   3. 其余不在白名单里的关键字全部丢弃；缺 `type` 但有 `properties`/`items` 时补齐。
 *
 * @param {unknown} schema - 原始 parameters。
 * @param {Record<string, unknown>} [defs] - 可用定义表。
 * @param {{ depth?: number, seen?: Set<string> }} [state] - 递归状态。
 * @returns {Record<string, unknown>}
 */
export function sanitizeToolSchema(schema, defs, state = {}) {
  const depth = state.depth ?? 0
  const seen = state.seen ?? new Set()
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return {}
  // 循环引用或过深：不再展开，给一个宽松对象，避免递归爆栈。
  if (depth > 12) return { type: 'object' }
  const source = schema
  const localDefs = defs ?? (typeof source.$defs === 'object' && source.$defs !== null
    ? source.$defs
    : typeof source.definitions === 'object' && source.definitions !== null ? source.definitions : {})

  // $ref 内联：只在同一份定义表里解析本地指针。
  if (typeof source.$ref === 'string' && source.$ref.startsWith('#')) {
    const name = source.$ref.replace(/^#\/(?:\$defs|definitions)\//, '')
    const target = localDefs?.[name]
    if (target === undefined || seen.has(name)) return { type: 'object' }
    return sanitizeToolSchema(target, localDefs, { depth: depth + 1, seen: new Set([...seen, name]) })
  }

  const out = {}
  for (const [key, value] of Object.entries(source)) {
    if (!TOOL_SCHEMA_ALLOWED.has(key)) continue
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      const properties = {}
      for (const [name, child] of Object.entries(value)) {
        properties[name] = sanitizeToolSchema(child, localDefs, { depth: depth + 1, seen })
      }
      out.properties = properties
      continue
    }
    if (key === 'items') {
      out.items = sanitizeToolSchema(value, localDefs, { depth: depth + 1, seen })
      continue
    }
    if (key === 'anyOf' && Array.isArray(value)) {
      out.anyOf = value.map(child => sanitizeToolSchema(child, localDefs, { depth: depth + 1, seen }))
      continue
    }
    out[key] = value
  }

  // Google 只认 anyOf：oneOf / allOf 转过去；const 转 enum。
  if (Array.isArray(source.oneOf)) {
    out.anyOf = source.oneOf.map(child => sanitizeToolSchema(child, localDefs, { depth: depth + 1, seen }))
  }
  if (Array.isArray(source.allOf)) {
    const merged = { ...out }
    for (const part of source.allOf) {
      const clean = sanitizeToolSchema(part, localDefs, { depth: depth + 1, seen })
      if (clean.properties !== undefined) merged.properties = { ...(merged.properties ?? {}), ...clean.properties }
      if (clean.required !== undefined) merged.required = [...new Set([...(merged.required ?? []), ...clean.required])]
    }
    Object.assign(out, merged)
  }
  if (source.const !== undefined) out.enum = [source.const]

  // required 只保留真的声明过的属性，避免 Google 侧因未知字段再报 400。
  if (Array.isArray(out.required) && typeof out.properties === 'object' && out.properties !== null) {
    const known = new Set(Object.keys(out.properties))
    out.required = out.required.filter(name => known.has(name))
    if (out.required.length === 0) delete out.required
  }
  if (out.type === undefined) {
    if (out.properties !== undefined) out.type = 'object'
    else if (out.items !== undefined) out.type = 'array'
    else if (Array.isArray(out.enum) && out.enum.length > 0) {
      // 由 enum 反推类型：全是字符串才是 string，全整数是 integer，其余数值是 number；
      // 混合类型不猜，交给上游按无类型处理。
      if (out.enum.every(item => typeof item === 'string')) out.type = 'string'
      else if (out.enum.every(item => Number.isInteger(item))) out.type = 'integer'
      else if (out.enum.every(item => typeof item === 'number')) out.type = 'number'
      else if (out.enum.every(item => typeof item === 'boolean')) out.type = 'boolean'
    }
  }
  return out
}

/**
 * 构造 MMSP 请求体。
 *
 * @param {object} input
 * @param {string} input.model - 模型 id（请求体里的 model）
 * @param {readonly object[]} input.messages - pi-ai Message 数组
 * @param {object} [input.options] - pi-ai SimpleStreamOptions（maxTokens/temperature/reasoning）
 * @param {readonly object[]} [input.tools] - pi-ai Tool 数组
 * @returns {{ model: string, messages: object[], config: object }}
 */
export function buildMmspBody({ model, messages, options = {}, tools }) {
  const converted = toMmspMessages(messages ?? [])
  const config = {}
  if (converted.systemPrompt !== undefined) config.system_prompt = converted.systemPrompt
  if (options.maxTokens !== undefined) config.max_tokens = options.maxTokens
  if (options.temperature !== undefined) config.temperature = options.temperature
  const thinking = toMmspThinking(options.reasoning)
  if (thinking !== undefined) config.thinking_level = thinking
  if (Array.isArray(tools) && tools.length > 0) {
    config.tools = tools.map(tool => ({
      name: tool.name,
      description: tool.description ?? '',
      ...(tool.parameters === undefined ? {} : { parameters: sanitizeToolSchema(tool.parameters) }),
    }))
    config.tool_choice = 'auto'
  }
  return { model, messages: converted.messages, config }
}

/**
 * 把 `fetch` 的响应体（ReadableStream<Uint8Array> 或 Node 可读流）解析成
 * MMSP JSON 事件的异步迭代器。
 *
 * 按 SSE 行扫描：`data:` 行累积，空行触发一次解析；无法解析的 data 行跳过。
 *
 * @param {AsyncIterable<Uint8Array | string>} body
 * @returns {AsyncGenerator<object>}
 */
export async function* createSseEventIterator(body) {
  const decoder = new TextDecoder()
  let pending = ''
  let dataLines = []

  const flush = function* () {
    if (dataLines.length === 0) return
    const payload = dataLines.join('\n').trim()
    dataLines = []
    if (payload.length === 0) return
    try {
      yield JSON.parse(payload)
    } catch {
      // 非 JSON 的 data 行（心跳等）忽略。
    }
  }

  for await (const chunk of body) {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let newline
    while ((newline = pending.search(/\r?\n/)) !== -1) {
      const line = pending.slice(0, newline)
      pending = pending.slice(pending[newline] === '\r' && pending[newline + 1] === '\n' ? newline + 2 : newline + 1)
      if (line === '') {
        yield* flush()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
  }
  // 收尾：解码器残留字节与没有尾随空行的最后事件。
  pending += decoder.decode()
  if (pending.trim().length > 0) {
    for (const line of pending.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    yield* flush()
  }
  yield* flush()
}

/** 一个空 assistant message 骨架（pi-ai 协议）。 */
export function emptyAssistantMessage({ api, provider, model }) {
  return {
    role: 'assistant',
    content: [],
    api,
    provider,
    model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'pending',
    timestamp: Date.now(),
  }
}

/**
 * MMSP usage → pi-ai Usage（成本一律 0：中转站单价不可读）。
 *
 * 实测（deepseek-flash）：response_tokens 只算可见正文，thinking 另计到
 * thoughts_tokens，两者之和才是生成总量（12 + 52 = max_tokens 64）。
 * pi-ai 的约定是 output 包含 reasoning，因此这里相加。
 */
export function toPiUsage(usage) {
  const cached = typeof usage?.cached_tokens === 'number' ? usage.cached_tokens : 0
  const prompt = typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : 0
  const response = typeof usage?.response_tokens === 'number' ? usage.response_tokens : 0
  const thoughts = typeof usage?.thoughts_tokens === 'number' ? usage.thoughts_tokens : 0
  const input = Math.max(0, prompt - cached)
  const output = response + thoughts
  return {
    input,
    output,
    cacheRead: cached,
    cacheWrite: 0,
    totalTokens: input + cached + output,
    ...(thoughts > 0 ? { reasoning: thoughts } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** MMSP finish_reason → pi-ai stopReason。未知与缺失都不假装正常结束。 */
export function toPiStopReason(finishReason) {
  switch (finishReason) {
    case 'tool_call':
      return 'toolUse'
    case 'length':
      return 'length'
    case 'stop':
      return 'stop'
    default:
      return 'error'
  }
}

/** 是否是 MMSP 的终止事件。 */
export function isStopEvent(event) {
  if (event?.event_type === 'stop') return true
  if (event?.finish_reason !== undefined && event?.finish_reason !== null && event?.finish_reason !== '') return true
  return event?.content_items === undefined && event?.usage_metadata != null
}

/**
 * 有状态的事件翻译器：MMSP JSON 事件 → pi-ai `AssistantMessageEvent`。
 *
 * 状态包含 pi-ai 协议的 blocks 与 partial message；调用方负责把返回的事件
 * push 进 `AssistantMessageEventStream`，并在流结束时用 `finish()` 收尾。
 *
 * 文本/思考：先 `.delta` 后 `.done` 时以 done 为准；只发 done 时补齐 start/end。
 * 工具调用：`.delta` 携带参数片段，`.done` 携带完整 JSON 字符串。
 *
 * @param {object} input
 * @param {object} input.partial - 从 emptyAssistantMessage 建造的骨架（会被原地更新）
 * @param {(event: object) => void} input.push - 事件推入函数
 */
export function createEventTranslator({ partial, push }) {
  /** block → 索引（partial.content.indexOf 恒等）。 */
  const indexOf = (block) => partial.content.indexOf(block)
  /** tool_call_id → 状态 { block, args, started }。 */
  const toolStates = new Map()
  /** 实测上游只在首个 tool_call.delta 带 id，后续 delta 的 tool_call_id 为空串。 */
  let lastToolId = null
  let textBlock = null
  let thinkingBlock = null
  let stopEvent = null

  const ensureText = () => {
    if (textBlock !== null) return textBlock
    textBlock = { type: 'text', text: '' }
    partial.content.push(textBlock)
    push({ type: 'text_start', contentIndex: indexOf(textBlock), partial })
    return textBlock
  }

  const ensureThinking = () => {
    if (thinkingBlock !== null) return thinkingBlock
    thinkingBlock = { type: 'thinking', thinking: '' }
    partial.content.push(thinkingBlock)
    push({ type: 'thinking_start', contentIndex: indexOf(thinkingBlock), partial })
    return thinkingBlock
  }

  const ensureTool = (id, name) => {
    let state = toolStates.get(id)
    if (state !== undefined) {
      if (typeof name === 'string' && name !== '' && state.block.name === '') state.block.name = name
      return state
    }
    const block = { type: 'toolCall', id, name: typeof name === 'string' ? name : '', arguments: {} }
    state = { block, args: '', started: false, receivedDone: false }
    toolStates.set(id, state)
    partial.content.push(block)
    return state
  }

  /** 空 id 的 delta 归给当前进行中的工具调用（上游只给首个事件带 id）。 */
  const resolveToolId = (id) => {
    const text = typeof id === 'string' ? id : ''
    if (text !== '') {
      lastToolId = text
      return text
    }
    return lastToolId
  }

  const startTool = (state) => {
    if (state.started) return
    state.started = true
    push({ type: 'toolcall_start', contentIndex: indexOf(state.block), partial })
  }

  const finishAll = () => {
    for (const block of partial.content) {
      if (block.type === 'text') {
        push({ type: 'text_end', contentIndex: indexOf(block), content: block.text, partial })
      } else if (block.type === 'thinking') {
        push({ type: 'thinking_end', contentIndex: indexOf(block), content: block.thinking, partial })
      } else if (block.type === 'toolCall') {
        const state = toolStates.get(block.id)
        if (state !== undefined) {
          startTool(state)
          const raw = state.args.length > 0 ? state.args : ''
          if (raw === '' || !state.receivedDone) {
            // 没等到 done 就结束流：参数残缺，不能伪装成合法调用（宿主会真的执行它）。
            block.arguments = {}
            block.argumentsError = 'tool call arguments stream ended before the done item'
          } else {
            try {
              const parsed = JSON.parse(raw)
              if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                block.arguments = parsed
              } else {
                block.arguments = {}
                block.argumentsError = 'tool call arguments were not a JSON object'
              }
            } catch {
              block.arguments = {}
              block.argumentsError = `tool call arguments were not valid JSON: ${raw.slice(0, 200)}`
            }
          }
        }
        push({ type: 'toolcall_end', contentIndex: indexOf(block), toolCall: block, partial })
      }
    }
  }

  /** 处理一个 MMSP 事件。 */
  const consume = (event) => {
    if (event === null || typeof event !== 'object') return
    if (isStopEvent(event)) {
      stopEvent = event
      return
    }
    const items = Array.isArray(event.content_items) ? event.content_items : []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const type = String(item.type ?? '')
      if (type === 'text.delta') {
        const block = ensureText()
        const delta = typeof item.text === 'string' ? item.text : ''
        block.text += delta
        push({ type: 'text_delta', contentIndex: indexOf(block), delta, partial })
      } else if (type === 'text.done') {
        const block = ensureText()
        const text = typeof item.text === 'string' ? item.text : ''
        // 上游可能不发 delta：以 done 为准补齐。
        if (!block.text.startsWith(text)) block.text = text
      } else if (type === 'thinking.delta') {
        const block = ensureThinking()
        const delta = typeof item.thinking === 'string' ? item.thinking : ''
        block.thinking += delta
        push({ type: 'thinking_delta', contentIndex: indexOf(block), delta, partial })
      } else if (type === 'thinking.done') {
        const block = ensureThinking()
        const thinking = typeof item.thinking === 'string' ? item.thinking : ''
        if (!block.thinking.startsWith(thinking)) block.thinking = thinking
      } else if (type === 'tool_call.delta') {
        const id = resolveToolId(item.tool_call_id)
        if (id === null) continue
        const state = ensureTool(id, item.name)
        startTool(state)
        const delta = typeof item.arguments === 'string' ? item.arguments : ''
        state.args += delta
        push({ type: 'toolcall_delta', contentIndex: indexOf(state.block), delta, partial })
      } else if (type === 'tool_call.done') {
        const id = resolveToolId(item.tool_call_id)
        if (id === null) continue
        const state = ensureTool(id, item.name)
        startTool(state)
        state.receivedDone = true
        if (typeof item.name === 'string' && item.name !== '') state.block.name = item.name
        if (typeof item.arguments === 'string' && item.arguments.length > 0) state.args = item.arguments
      }
    }
  }

  return {
    consume,
    /**
     * 收尾：发出所有块结束事件，返回最终 stop 信息。
     * @returns {{ finishReason: string, usage: object | null }}
     */
    finish() {
      finishAll()
      const usage = stopEvent?.usage_metadata ?? null
      const finishReason = typeof stopEvent?.finish_reason === 'string' ? stopEvent.finish_reason : ''
      return { finishReason, usage }
    },
    /** 终止事件是否已到。 */
    get stopped() {
      return stopEvent !== null
    },
    /** 终止事件的原始信息（api.mjs 用于区分「没收到 stop」与「finish_reason 异常」）。 */
    get stopEvent() {
      return stopEvent
    },
  }
}
