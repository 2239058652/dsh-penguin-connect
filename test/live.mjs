/**
 * 真实连通性验证：直接打 Penguin Go 的 MMSP 端点，打印事件序列。
 * 会产生极少量额度消耗，只在手动运行时使用。
 *
 *   node test/live.mjs [model]          普通对话
 *   node test/live.mjs [model] --tools  带工具声明的请求（验证 tool_call 路径）
 *   node test/live.mjs [model] --image  带 1x1 图片输入（验证 image_url 路径）
 */

import { resolveApiKey } from '../lib/auth.mjs'
import { buildMmspBody, createEventTranslator, createSseEventIterator, emptyAssistantMessage, toPiStopReason, toPiUsage } from '../lib/mmsp.mjs'
import { DEFAULT_BASE_URL, PAGE_UA } from '../lib/models.mjs'

const withTools = process.argv.includes('--tools')
const withImage = process.argv.includes('--image')
const model = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'deepseek-flash'
const apiKey = resolveApiKey()
if (apiKey === undefined) {
  console.error('缺少 PENGUINGO_API_KEY（环境变量或 ~/.dsh/.credentials.yaml）')
  process.exit(2)
}

/** 2x2 纯红 PNG。 */
const RED_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR42mP8z8BQz8DAwMDAAAAPAgIA65tVcwAAAABJRU5ErkJggg=='

const tools = withTools
  ? [{ name: 'get_weather', description: 'Get weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
  : undefined

const body = buildMmspBody({
  model,
  messages: [{
    role: 'user',
    content: withImage
      ? [
        { type: 'image', mimeType: 'image/png', data: RED_PNG },
        { type: 'text', text: '这张图片是什么颜色？只回答颜色名。' },
      ]
      : withTools ? 'What is the weather in Shenzhen? Use the get_weather tool.' : '用一句话介绍你自己',
    timestamp: 0,
  }],
  options: { maxTokens: withTools || withImage ? 2048 : 64 },
  tools,
})

const startedAt = Date.now()
const response = await fetch(`${DEFAULT_BASE_URL}/stream`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': PAGE_UA,
    origin: 'https://go.penguin.ooo',
    authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify(body),
})

console.log('HTTP', response.status, response.headers.get('content-type'))
if (!response.ok) {
  console.log((await response.text()).slice(0, 1000))
  process.exit(1)
}

const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model })
const events = []
const translator = createEventTranslator({ partial, push: event => events.push(event) })
let firstItemAt
let rawEvents = 0
for await (const event of createSseEventIterator(response.body)) {
  rawEvents += 1
  if (firstItemAt === undefined) firstItemAt = Date.now() - startedAt
  translator.consume(event)
  if (rawEvents <= 6 || JSON.stringify(event).includes('tool_call')) {
    console.log('EVENT', JSON.stringify(event).slice(0, 500))
  }
  if (translator.stopped) break
}
const { finishReason, usage } = translator.finish()
console.log('---')
console.log('stop:', translator.stopped, 'finish_reason:', finishReason, 'stopReason:', toPiStopReason(finishReason))
console.log('usage:', JSON.stringify(toPiUsage(usage)))
console.log('rawEvents:', rawEvents, 'ttftMs:', firstItemAt, 'totalMs:', Date.now() - startedAt)
console.log('pi event types:', events.map(event => event.type).join(','))
console.log('content:', JSON.stringify(partial.content).slice(0, 1000))
if (partial.content.some(block => block.type === 'toolCall')) {
  console.log('tool calls OK:', JSON.stringify(partial.content.filter(block => block.type === 'toolCall')))
} else if (withTools) {
  console.log('tool calls: 本次回答未触发工具调用（模型行为，不代表协议失败）')
}
