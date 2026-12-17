/**
 * MMSP 协议核心：请求构造、SSE 解析、事件翻译。
 *
 * 全部以纯函数实现（除 SSE 迭代器外没有 IO），便于单独测试：
 * - `buildMmspBody`：pi-ai `TranscriptContext` + 请求选项 → MMSP 请求体
 * - `createSseEventIterator`：字节流 → MMSP JSON 事件
 * - `createEventTranslator`：MMSP JSON 事件 → pi-ai `AssistantMessageEvent`
 *
 * 协议来自 PenguinHarness（penguin-harness）使用的 `@prismshadow/mmsp` 客户端
 * （0.6.x：`library/model`、`packages/core/src/llm/generative-model.ts` 的用法与测试
 * fixture `packages/server/test/fixtures/mmsp-server.ts`）以及 Penguin Go 的实测请求：
 *
 *   POST https://go.penguin.ooo/api/v1/stream
 *   { "model": "...", "messages": [...], "config": { ... } }
 *
 *   data: {"role":"assistant","event_type":"delta","content_items":[...],
 *          "usage_metadata":null,"finish_reason":null}
 *   data: {"role":"assistant","event_type":"stop","content_items":[],
 *          "usage_metadata":{...},"finish_reason":"stop"}
 *   data: [DONE]                       ← 流终止哨兵（MMSP 客户端按它读到流尾）
 *   data: {"error": {...}}             ← 流中途的错误信封，整条响应以它失败
 *
 * 与旧稿的三处关键差异（都由上面的客户端源码确认）：
 * - `event_type` 只有 `delta` / `stop`，`stop` 恰好一次且必带 usage 与 finish_reason；
 * - 内容项按“组”流式输出、**组之间不交错**：`K.delta…` 后跟一个 `K.done`，
 *   流顺序上的 done 项就是助手消息。因此同一段文本/思考结束后要新开一个块；
 * - `tool_call.done` 的 `arguments` 是**已解析的对象**（delta 片段才是 JSON 字符串）；
 *   首个 `tool_call.delta` 带 `name` 与 `tool_call_id`，后续片段两者都是空串；
 *   Gemini 的 functionCall 没有 id，MMSP 用**函数名**当 id，并行同名调用会撞 id。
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

/**
 * 去掉入站时为去重加上的 `#n` 后缀，还原上游的原始 `tool_call_id`。
 *
 * Gemini 的 functionCall 没有 id，MMSP 用函数名当 id，同一回合里两次同名调用会撞；
 * inbound 用 `#2` / `#3` 去重（与 PenguinHarness 的 `ToolCallIdAllocator` 同口径），
 * outbound（回放历史、回 tool_result）必须还原成原始 id —— Gemini 靠它配对函数响应。
 *
 * @param {unknown} id - pi-ai 工具调用 id。
 * @returns {string}
 */
export function stripToolCallIdSuffix(id) {
  return typeof id === 'string' ? id.replace(/#\d+$/, '') : ''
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
        items.push(toolCallDone(block.name, JSON.stringify(block.arguments ?? {}), stripToolCallIdSuffix(block.id)))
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
        toolResultItems.push(toolResultDone(text, stripToolCallIdSuffix(message.toolCallId), images))
        break
      }
      default:
        break
    }
  }
  flushToolResults()
  return { messages: out, systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n') : undefined }
}

/**
 * pi-ai thinking level → MMSP thinking level。
 *
 * MMSP 的枚举是六档：`none / low / medium / high / xhigh / max`（PenguinHarness 的
 * `THINKING_LEVEL_NAMES` 与 MMSP 的 `ThinkingLevel` 同名）。pi-ai 多一个 `minimal`，
 * 落在 `none` 与 `low` 之间，没有对应档位时取最近的 `low`。
 *
 * 旧稿把 `medium` / `xhigh` 映射成 null（不下发），等于把上游支持的档位静默砍掉；
 * 这里原样透传，未请求时才不发送。
 */
export function toMmspThinking(level) {
  switch (level) {
    case undefined:
    case null:
      return undefined
    case 'off':
    case 'none':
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
 * 与 MMSP 客户端的 `buildUniConfig` 对齐：
 * - `tools` 只在有工具时发送（空数组会被严格的 OpenAI 兼容服务端 400）；
 * - `tool_choice` 只在有工具时显式 `auto`（MMSP 的协议默认在有工具时也是 auto）；
 * - `thinking_summary` 随思考档位请求：网页/客户端都靠它才看得到思考流；
 * - `temperature` **对 Gemini 系不发**：MMSP 的 Gemini 客户端拒绝任何 temperature
 *   （`SKILL.md` § "Config parameters the model may reject"），发过去只会 400。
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
  if (options.maxTokens !== undefined && options.maxTokens > 0) config.max_tokens = options.maxTokens
  // Gemini 客户端拒绝任何 temperature（Google 的两个客户端都是），不发。
  if (options.temperature !== undefined && !/^gemini/i.test(String(model ?? ''))) {
    config.temperature = options.temperature
  }
  const thinking = toMmspThinking(options.reasoning)
  if (thinking !== undefined) {
    config.thinking_level = thinking
    if (thinking !== 'none') config.thinking_summary = true
  }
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
 * MMSP 流的终止哨兵：`data: [DONE]`。
 *
 * MMSP 的客户端读到它才停止；它出现在 `stop` 事件之后。按对象身份判断，避免和
 * 上游事件里的同名键混淆。
 */
export const MMSP_STREAM_END = Object.freeze({ __mmsp: 'stream-end' })

/** 一个流中途的错误信封 `data: {"error": {...}}`；MMSP 的 `mmsp` 客户端把它抛成 UpstreamError。 */
export function mmspStreamError(error) {
  return { __mmsp: 'error', error }
}

/** 是否是终止哨兵。 */
export function isStreamEnd(event) {
  return event === MMSP_STREAM_END || (event !== null && typeof event === 'object' && event.__mmsp === 'stream-end')
}

/** 是否是错误信封。 */
export function isStreamError(event) {
  return event !== null && typeof event === 'object' && event.__mmsp === 'error'
}

/**
 * 把 `fetch` 的响应体（ReadableStream<Uint8Array> 或 Node 可读流）解析成
 * MMSP 事件（外加终止哨兵 / 错误信封）的异步迭代器。
 *
 * 按 SSE 行扫描：`data:` 行累积，空行触发一次解析；无法解析的 data 行跳过。
 * `[DONE]` 与 `{"error": …}` 按 MMSP 的约定单独产出，交给调用方收尾或抛错。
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
    if (payload === '[DONE]') {
      yield MMSP_STREAM_END
      return
    }
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      // 非 JSON 的 data 行（心跳等）忽略。
      return
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // MMSP 的流内错误：`{error: {…}}` 且没有内容项（正常事件一定有 content_items）。
      if (parsed.error !== undefined && parsed.content_items === undefined) {
        yield mmspStreamError(parsed.error)
        return
      }
    }
    yield parsed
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
 * 一个 usage 桶的 token 数。
 *
 * MMSP 0.6.x 的 `usage_metadata` 每个桶都是**按模态拆分**的对象
 * （`{ text, image, video, audio, tool }`，见 `SKILL.md` 与 PenguinHarness 的
 * `usageToTokenCounts`），早期服务端（含 Penguin Go 实测的响应）给的是裸数字。
 * 两种都要认；`tool` 是计费的调用次数、不是 token，不计入。
 *
 * @param {unknown} bucket - 一个 usage 桶。
 * @returns {number}
 */
export function usageBucketTokens(bucket) {
  if (typeof bucket === 'number' && Number.isFinite(bucket)) return bucket
  if (bucket !== null && typeof bucket === 'object') {
    let total = 0
    for (const modality of ['text', 'image', 'video', 'audio']) {
      const value = bucket[modality]
      if (typeof value === 'number' && Number.isFinite(value)) total += value
    }
    return total
  }
  return 0
}

/**
 * MMSP usage → pi-ai Usage（成本一律 0：中转站单价不可读）。
 *
 * 口径以 MMSP 自己为准（`SKILL.md` § Supported-model registry 的 pricing key 说明）：
 * - `prompt_tokens` 是**非缓存输入**（cache miss），`cached_tokens` 是命中缓存的输入；
 * - `thoughts_tokens` + `response_tokens` 是生成量，pi-ai 的 `output` 已含思考；
 * - 因此 `input = prompt_tokens`、`cacheRead = cached_tokens`（**不是** prompt − cached），
 *   `totalTokens = input + cacheRead + output`，与 pi-ai 各家 provider 的公式一致。
 *
 * 旧稿用 `input = prompt − cached`：实测上游 `cached_tokens (128) > prompt_tokens (97)`
 * 时会把 input 压成 0，并丢掉那 97 个未命中 token。
 *
 * @param {unknown} usage - `stop` 事件的 usage_metadata。
 * @returns {object} pi-ai Usage。
 */
export function toPiUsage(usage) {
  const prompt = usageBucketTokens(usage?.prompt_tokens)
  const cached = usageBucketTokens(usage?.cached_tokens)
  const response = usageBucketTokens(usage?.response_tokens)
  const thoughts = usageBucketTokens(usage?.thoughts_tokens)
  const input = prompt
  const output = response + thoughts
  const responseBucket = usage?.response_tokens
  const imageOutput = responseBucket !== null && typeof responseBucket === 'object'
    && typeof responseBucket.image === 'number' && Number.isFinite(responseBucket.image)
    ? responseBucket.image
    : 0
  return {
    input,
    output,
    cacheRead: cached,
    cacheWrite: 0,
    totalTokens: input + cached + output,
    ...(thoughts > 0 ? { reasoning: thoughts } : {}),
    ...(imageOutput > 0 ? { imageOutput } : {}),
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

/** 是否是 MMSP 的终止事件（`stop` 恰好一次，带 usage 与 finish_reason）。 */
export function isStopEvent(event) {
  if (event === null || typeof event !== 'object') return false
  if (isStreamEnd(event) || isStreamError(event)) return false
  if (event.event_type === 'stop') return true
  if (event.finish_reason !== undefined && event.finish_reason !== null && event.finish_reason !== '') return true
  return event.content_items === undefined && event.usage_metadata != null
}

/**
 * 有状态的事件翻译器：MMSP JSON 事件 → pi-ai `AssistantMessageEvent`。
 *
 * 状态包含 pi-ai 协议的 blocks 与 partial message；调用方负责把返回的事件
 * push 进 `AssistantMessageEventStream`，并在流结束时用 `finish()` 收尾。
 *
 * 与 MMSP 的流式文法一一对应（`SKILL.md` § Streaming）：
 * - 内容项按组输出、组间不交错；每组以 `.done` 收尾，`.done` 才是完整内容。
 *   因此每遇到一个 `.done` 就结束当前块，下一组同类型内容会**新开一个块**，
 *   而不是把所有文本都塞进同一个块（旧稿会把「工具调用前的说明 + 调用后的总结」
 *   合并到同一块，顺序错位）。
 * - 工具调用：首个 `.delta` 带 `name` / `tool_call_id`，后续片段两者都是空串；
 *   `.done` 的 `arguments` 是**已解析对象**，也兼容字符串。
 * - 同一回合里两次同名调用（Gemini 用函数名当 id）会给第二个加 `#2` 后缀；
 *   回放历史时用 {@link stripToolCallIdSuffix} 还原。
 *
 * @param {object} input
 * @param {object} input.partial - 从 emptyAssistantMessage 建造的骨架（会被原地更新）
 * @param {(event: object) => void} input.push - 事件推入函数
 */
export function createEventTranslator({ partial, push }) {
  /** block → 索引（partial.content.indexOf 恒等）。 */
  const indexOf = (block) => partial.content.indexOf(block)
  /** 本次响应用过的工具调用 id（并行同名调用去重用）。 */
  const usedToolIds = new Set()
  /** 上游连 id 都不给时的兜底编号。 */
  let syntheticToolCalls = 0
  /** 正在流式输出的项（MMSP 分组不交错，同一时刻最多一个）。 */
  let open = null
  let stopEvent = null

  /**
   * 给一次工具调用分配本响应内唯一的 id。
   * @param {string} providerId - 上游给的 id（可能为空）。
   * @param {string} name - 工具名（无 id 时优先用它，与 MMSP 对 Gemini 的做法一致）。
   * @returns {string}
   */
  const allocateToolId = (providerId, name) => {
    const base = providerId !== ''
      ? providerId
      : name !== '' ? name : `call_${++syntheticToolCalls}`
    let id = base
    for (let n = 2; usedToolIds.has(id); n += 1) id = `${base}#${n}`
    usedToolIds.add(id)
    return id
  }

  /** 从 done 项或累积片段确定工具调用的参数。 */
  const settleToolArguments = (item, sawDone) => {
    const block = item.block
    block.arguments = {}
    if (!sawDone) {
      block.argumentsError = 'tool call arguments stream ended before the done item'
      return
    }
    if (item.argsObject !== undefined) {
      if (item.argsObject !== null && typeof item.argsObject === 'object' && !Array.isArray(item.argsObject)) {
        block.arguments = item.argsObject
      } else {
        block.argumentsError = 'tool call arguments were not a JSON object'
      }
      return
    }
    const raw = item.args
    if (raw === '') {
      block.argumentsError = 'tool call arguments stream ended before the done item'
      return
    }
    try {
      const parsed = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) block.arguments = parsed
      else block.argumentsError = 'tool call arguments were not a JSON object'
    } catch {
      block.argumentsError = `tool call arguments were not valid JSON: ${raw.slice(0, 200)}`
    }
  }

  /** 结束当前项，发出它的 `*_end`（工具调用若没等到 done，参数标记为残缺）。 */
  const closeOpen = () => {
    const item = open
    open = null
    if (item === null) return
    if (item.kind === 'text') {
      push({ type: 'text_end', contentIndex: indexOf(item.block), content: item.block.text, partial })
    } else if (item.kind === 'thinking') {
      push({ type: 'thinking_end', contentIndex: indexOf(item.block), content: item.block.thinking, partial })
    } else {
      settleToolArguments(item, item.sawDone)
      push({ type: 'toolcall_end', contentIndex: indexOf(item.block), toolCall: item.block, partial })
    }
  }

  /** 开一个新的文本 / 思考块。 */
  const openTextual = (kind, text) => {
    const block = kind === 'text' ? { type: 'text', text } : { type: 'thinking', thinking: text }
    partial.content.push(block)
    push({ type: kind === 'text' ? 'text_start' : 'thinking_start', contentIndex: indexOf(block), partial })
    open = { kind, block }
    return open
  }

  /** 开一个新的工具调用块。 */
  const openTool = (providerId, name) => {
    const id = allocateToolId(providerId, name)
    const block = { type: 'toolCall', id, name, arguments: {} }
    partial.content.push(block)
    push({ type: 'toolcall_start', contentIndex: indexOf(block), partial })
    open = { kind: 'tool', block, providerId, args: '', argsObject: undefined, sawDone: false }
    return open
  }

  /** 处理 `K.delta`。 */
  const consumeDelta = (kind, item) => {
    if (kind === 'tool') {
      const providerId = typeof item.tool_call_id === 'string' ? item.tool_call_id.trim() : ''
      // 换了一次调用（id 变了）：按截断收尾上一项，再开新块。
      if (open !== null && open.kind === 'tool' && providerId !== '' && providerId !== open.providerId) closeOpen()
      if (open === null || open.kind !== 'tool') {
        if (open !== null) closeOpen()
        const name = typeof item.name === 'string' ? item.name : ''
        openTool(providerId, name)
      } else if (open.block.name === '' && typeof item.name === 'string' && item.name !== '') {
        open.block.name = item.name
      }
      const delta = typeof item.arguments === 'string' ? item.arguments : ''
      open.args += delta
      push({ type: 'toolcall_delta', contentIndex: indexOf(open.block), delta, partial })
      return
    }

    if (open !== null && open.kind !== kind) closeOpen()
    if (open === null) openTextual(kind, '')
    const delta = kind === 'text'
      ? (typeof item.text === 'string' ? item.text : '')
      : (typeof item.thinking === 'string' ? item.thinking : '')
    if (kind === 'text') open.block.text += delta
    else open.block.thinking += delta
    push({ type: kind === 'text' ? 'text_delta' : 'thinking_delta', contentIndex: indexOf(open.block), delta, partial })
  }

  /** 处理 `K.done`（组结束，内容是权威值）。 */
  const consumeDone = (kind, item) => {
    if (kind === 'tool') {
      const providerId = typeof item.tool_call_id === 'string' ? item.tool_call_id.trim() : ''
      if (open !== null && open.kind === 'tool' && providerId !== '' && providerId !== open.providerId) closeOpen()
      if (open === null || open.kind !== 'tool') {
        if (open !== null) closeOpen()
        const name = typeof item.name === 'string' ? item.name : ''
        openTool(providerId, name)
      }
      const active = open
      open = null
      if (typeof item.name === 'string' && item.name !== '' && active.block.name === '') active.block.name = item.name
      if (item.arguments !== undefined && item.arguments !== null) {
        if (typeof item.arguments === 'string') active.args = item.arguments
        else if (typeof item.arguments === 'object') active.argsObject = item.arguments
      }
      active.sawDone = true
      settleToolArguments(active, true)
      push({ type: 'toolcall_end', contentIndex: indexOf(active.block), toolCall: active.block, partial })
      return
    }

    const text = kind === 'text'
      ? (typeof item.text === 'string' ? item.text : '')
      : (typeof item.thinking === 'string' ? item.thinking : '')
    if (open !== null && open.kind === kind) {
      const active = open
      open = null
      // done 是完整内容：非空时以它为准，空串时保留已累积的片段。
      if (text !== '') {
        if (kind === 'text') active.block.text = text
        else active.block.thinking = text
      }
      push({
        type: kind === 'text' ? 'text_end' : 'thinking_end',
        contentIndex: indexOf(active.block),
        content: kind === 'text' ? active.block.text : active.block.thinking,
        partial,
      })
      return
    }
    // 没有对应 delta（只发 done）：补齐 start + end。
    if (open !== null) closeOpen()
    const active = openTextual(kind, text)
    open = null
    push({
      type: kind === 'text' ? 'text_end' : 'thinking_end',
      contentIndex: indexOf(active.block),
      content: text,
      partial,
    })
  }

  /** 处理一个 MMSP 事件。 */
  const consume = (event) => {
    if (event === null || typeof event !== 'object') return
    if (isStreamEnd(event) || isStreamError(event)) return
    if (isStopEvent(event)) {
      closeOpen()
      stopEvent = event
      return
    }
    const items = Array.isArray(event.content_items) ? event.content_items : []
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const type = String(item.type ?? '')
      const kind = type.startsWith('text.') ? 'text'
        : type.startsWith('thinking.') ? 'thinking'
          : type.startsWith('tool_call.') ? 'tool'
            : null
      if (kind === null) continue
      if (type.endsWith('.delta')) consumeDelta(kind, item)
      else if (type.endsWith('.done')) consumeDone(kind, item)
    }
  }

  return {
    consume,
    /**
     * 收尾：结束仍在输出的项，返回最终 stop 信息。
     * @returns {{ finishReason: string, usage: object | null }}
     */
    finish() {
      closeOpen()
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
