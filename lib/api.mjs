/**
 * pi-ai 自定义 API：直接说 MMSP，不经过本地 HTTP 端口。
 *
 * pi-ai 的 `ProviderStreams` 契约只有 `stream` 与 `streamSimple`；`PiAiAdapter`
 * 通过 `models.streamSimple()` 调用到 provider 的这两个函数，宿主拿到的是
 * pi-ai 的 `AssistantMessageEvent` 流。这里把 pi-ai 的 `TranscriptContext` 翻译成
 * MMSP 请求、把响应 SSE 翻译回 pi-ai 事件。
 *
 * 为什么不用 `openai-completions` + 本地 shim：
 * - Penguin Go 的非 VIP key 只开放 MMSP 协议，`/api/v1/responses` 一律 403 `vip_required`；
 * - 自定义 API 省掉一个常驻端口、两个方向的二次编码和进程生命周期问题。
 *
 * @module dsh-penguin-connect/api
 */

import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { getDeclaredTools } from '@earendil-works/pi-ai/utils/transcript'
import {
  buildMmspBody,
  createEventTranslator,
  createSseEventIterator,
  emptyAssistantMessage,
  isStreamEnd,
  isStreamError,
  toPiStopReason,
  toPiUsage,
} from './mmsp.mjs'
import { PAGE_UA } from './models.mjs'
import { credentialsFile } from './auth.mjs'

/** 请求体里的 origin 头：由 baseUrl 推导，换了中继也不会带着旧域名。 */
function originOf(baseUrl) {
  try {
    return new URL(String(baseUrl())).origin
  } catch {
    return 'https://go.penguin.ooo'
  }
}

/**
 * MMSP 在流中途报告的错误信封（`data: {"error": {…}}`）。
 *
 * MMSP 客户端把它抛成 `UpstreamError`：`error_type` 是服务端异常类名，`message` 是原因。
 * 这里保留原文（截断）而不是只说「流结束了」，否则 401 / 模型不在表里 / 上游 400
 * 全都会退化成同一句无法排查的报错。
 */
export class MmspStreamError extends Error {
  constructor(envelope) {
    const error = envelope !== null && typeof envelope === 'object' ? envelope : { message: String(envelope) }
    const type = typeof error.error_type === 'string' ? error.error_type : ''
    const message = typeof error.message === 'string' ? error.message : JSON.stringify(error).slice(0, 500)
    super(`MMSP upstream error${type === '' ? '' : ` (${type})`}: ${message}`)
    this.name = 'MmspStreamError'
    this.errorType = type
    this.envelope = error
  }
}

/** 请求结束信息 → pi-ai 事件（成功 `done` / 失败 `error`）。 */
function pushTerminal(stream, partial, { aborted }) {
  partial.stopReason = aborted ? 'aborted' : partial.stopReason
  if (partial.stopReason === 'pending') partial.stopReason = aborted ? 'aborted' : 'error'
  if (partial.stopReason === 'error' || partial.stopReason === 'aborted') {
    stream.push({ type: 'error', reason: partial.stopReason, error: partial })
  } else {
    stream.push({ type: 'done', reason: partial.stopReason, message: partial })
  }
  stream.end()
}

/** stop 之后等待流尾的上限：够读到 `[DONE]`，又不会因为上游不关流把请求挂死。 */
export const DRAIN_AFTER_STOP_MS = 15_000

/**
 * 从迭代器读下一个值；到点还没来就关掉迭代器、当作流结束。
 *
 * @param {AsyncIterator<object>} iterator
 * @param {number} ms - 剩余等待毫秒数（≤0 立即超时）。
 * @returns {Promise<{ done: boolean, value?: object }>}
 */
function nextWithin(iterator, ms) {
  if (ms <= 0) {
    void Promise.resolve(iterator.return?.(undefined)).catch(() => undefined)
    return Promise.resolve({ done: true })
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void Promise.resolve(iterator.return?.(undefined)).catch(() => undefined)
      resolve({ done: true })
    }, ms)
    Promise.resolve(iterator.next()).then(
      (step) => {
        clearTimeout(timer)
        resolve(step)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 创建一个 MMSP 版的 pi-ai `ProviderStreams` 实现。
 *
 * @param {object} input
 * @param {() => string | undefined} input.baseUrl - 每次请求读取的 MMSP base URL（以 /v1 结尾）
 * @param {(provider: string) => Promise<string | undefined>} input.resolveApiKey - 请求级凭证
 * @returns {{ stream: Function, streamSimple: Function }}
 */
export function createMmspApi({ baseUrl, resolveApiKey }) {
  /**
   * @param {object} model - pi-ai Model
   * @param {object} context - pi-ai TranscriptContext（已 normalize）
   * @param {object} [options] - pi-ai StreamOptions / SimpleStreamOptions
   */
  const stream = (model, context, options = {}) => {
    const stream = createAssistantMessageEventStream()
    const partial = emptyAssistantMessage({ api: model.api, provider: model.provider, model: model.id })
    const push = (event) => stream.push(event)

    /** 主流程：失败也走 `error` 事件，pi-ai 约定流内不 throw。 */
    const run = async () => {
      const tools = getDeclaredTools(context.messages)
      // 注意：pi-ai 的 normalizeContext 已把 systemPrompt 折进首条 system 消息，
      // `toMmspMessages` 会把它合并成 config.system_prompt，这里不能再额外前置一次。
      const body = buildMmspBody({
        model: model.id,
        messages: context.messages,
        options,
        tools,
      })
      // 宿主给的预算不能超过这个模型的输出上限：pi-ai 的 `model.maxTokens` 已经是
      // 目录上限与 DEFAULT_MAX_TOKENS 的较小值，这里再压一次，避免把手动放大预算
      // 原样推给上游（旧稿只压了元数据，请求路径上没压）。
      if (body.config.max_tokens !== undefined && typeof model.maxTokens === 'number'
        && model.maxTokens > 0) {
        body.config.max_tokens = Math.min(body.config.max_tokens, model.maxTokens)
      }
      const key = options.apiKey ?? await resolveApiKey(model.provider)
      if (typeof key !== 'string' || key.length === 0) {
        throw new Error(
          `Penguin Go 未配置 API key：在 ${credentialsFile()} 写入 PENGUINGO_API_KEY，或设置同名环境变量`,
        )
      }
      const endpoint = `${String(baseUrl()).replace(/\/+$/, '')}/stream`
      const headers = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'user-agent': PAGE_UA,
        origin: originOf(baseUrl()),
        ...Object.fromEntries(Object.entries(options.headers ?? {}).filter(([, value]) => typeof value === 'string')),
        authorization: `Bearer ${key}`,
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      if (!response.ok) {
        let detail = ''
        try {
          detail = (await response.text()).slice(0, 2000)
        } catch {
          // 读不到 body 也能报状态码。
        }
        throw new Error(`MMSP endpoint answered HTTP ${response.status}: ${detail || response.statusText}`)
      }
      if (response.body === null) throw new Error('MMSP endpoint returned no response body')

      push({ type: 'start', partial })
      const translator = createEventTranslator({ partial, push })
      // `[DONE]` 是 MMSP 的流终止哨兵；`{"error":…}` 是流中途的错误信封。
      // 两者都要读，否则错误信封会被当成「没有内容的事件」丢掉，最后只剩
      // 一句无法排查的 "stream ended without a stop event"。
      let sawStreamEnd = false
      let streamError = null
      // 收到 stop 后继续把流读到 `[DONE]`（MMSP 客户端在 stop 之后才读到流尾，提前
      // 断开连接可能让上游的记录不完整）；但给这段收尾设上限，避免上游发了 stop
      // 却不关流时把整个请求挂住。
      let drainUntil = 0
      const iterator = createSseEventIterator(response.body)[Symbol.asyncIterator]()
      for (;;) {
        const step = drainUntil === 0
          ? await iterator.next()
          : await nextWithin(iterator, drainUntil - Date.now())
        if (step.done) break
        const event = step.value
        if (isStreamEnd(event)) {
          sawStreamEnd = true
          break
        }
        if (isStreamError(event)) {
          streamError = event.error
          break
        }
        translator.consume(event)
        if (translator.stopped && drainUntil === 0) drainUntil = Date.now() + DRAIN_AFTER_STOP_MS
      }
      if (streamError !== null) throw new MmspStreamError(streamError)
      const { finishReason, usage } = translator.finish()
      partial.usage = toPiUsage(usage)
      if (!translator.stopped) {
        // 没有 stop：若上游给了 `[DONE]` 且确实产出了内容，就当正常结束（内容不能丢）；
        // 其余情况仍按协议错误处理，避免把一次断流伪装成完整回复。
        const hasContent = partial.content.length > 0
        if (!(sawStreamEnd && hasContent)) throw new Error('MMSP stream ended without a stop event')
        partial.stopReason = 'stop'
        partial.responseModel = model.id
        if (partial.content.some(block => block.type === 'toolCall')) partial.stopReason = 'toolUse'
        pushTerminal(stream, partial, { aborted: options.signal?.aborted === true })
        return
      }
      if (finishReason === '') throw new Error('MMSP stop event carried no finish_reason')
      partial.stopReason = toPiStopReason(finishReason)
      if (partial.stopReason === 'error') {
        partial.errorMessage = `MMSP stream ended with unknown finish_reason: ${finishReason}`
      }
      // 实测上游在触发工具调用时仍报 finish_reason "stop"。pi-ai 语义里工具调用
      // 属于 toolUse；不纠正的话宿主可能把工具回合当成正常结束。
      if (partial.stopReason === 'stop' && partial.content.some(block => block.type === 'toolCall')) {
        partial.stopReason = 'toolUse'
      }
      partial.responseModel = model.id
      pushTerminal(stream, partial, { aborted: options.signal?.aborted === true })
    }

    run().catch((error) => {
      partial.stopReason = options.signal?.aborted === true ? 'aborted' : 'error'
      partial.errorMessage = error instanceof Error ? error.message : String(error)
      // 收到 start 之后失败也发 error 事件（pi-ai 协议允许）；信号已中止则标记 aborted。
      push({ type: 'error', reason: partial.stopReason, error: partial })
      stream.end()
    })

    return stream
  }

  return { stream, streamSimple: stream }
}
