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
      for await (const event of createSseEventIterator(response.body)) {
        translator.consume(event)
        if (translator.stopped) break
      }
      const { finishReason, usage } = translator.finish()
      if (!translator.stopped) throw new Error('MMSP stream ended without a stop event')
      if (finishReason === '') throw new Error('MMSP stop event carried no finish_reason')
      partial.usage = toPiUsage(usage)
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
