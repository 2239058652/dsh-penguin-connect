/**
 * MMSP 协议转换与事件翻译的单测（不联网、不依赖 pi-ai 运行时）。
 * 运行：node --test test/mmsp.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildMmspBody,
  createEventTranslator,
  createSseEventIterator,
  emptyAssistantMessage,
  toMmspMessages,
  toPiStopReason,
  toPiUsage,
} from '../lib/mmsp.mjs'

/** 按块喂 SSE 文本，收集事件。 */
async function collect(chunks) {
  async function* source() {
    for (const chunk of chunks) yield new TextEncoder().encode(chunk)
  }
  const events = []
  for await (const event of createSseEventIterator(source())) events.push(event)
  return events
}

test('toMmspMessages：system 合并、user/assistant 原样、toolResult 合并为一条 user 消息', () => {
  const converted = toMmspMessages([
    { role: 'system', content: 'You are helpful.', timestamp: 0 },
    { role: 'user', content: 'hi', timestamp: 0 },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'let me check' },
        { type: 'thinking', thinking: 'hmm' },
        { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.txt' } },
      ],
      timestamp: 0,
    },
    { role: 'toolResult', toolCallId: 'call_1', toolName: 'read', content: [{ type: 'text', text: 'file body' }], isError: false, timestamp: 0 },
    { role: 'toolResult', toolCallId: 'call_2', toolName: 'read', content: 'second', isError: false, timestamp: 0 },
    { role: 'user', content: 'next', timestamp: 0 },
  ])
  assert.equal(converted.systemPrompt, 'You are helpful.')
  assert.deepEqual(converted.messages[0], { role: 'user', content_items: [{ type: 'text.done', text: 'hi' }] })
  assert.deepEqual(converted.messages[1], {
    role: 'assistant',
    content_items: [
      { type: 'text.done', text: 'let me check' },
      { type: 'thinking.done', thinking: 'hmm' },
      { type: 'tool_call.done', name: 'read', arguments: '{"path":"a.txt"}', tool_call_id: 'call_1' },
    ],
  })
  assert.deepEqual(converted.messages[2], {
    role: 'user',
    content_items: [
      { type: 'tool_result.done', text: 'file body', tool_call_id: 'call_1' },
      { type: 'tool_result.done', text: 'second', tool_call_id: 'call_2' },
    ],
  })
  assert.deepEqual(converted.messages[3], { role: 'user', content_items: [{ type: 'text.done', text: 'next' }] })
})

test('toMmspMessages：中途 system 转 <system-reminder> 用户消息', () => {
  const converted = toMmspMessages([
    { role: 'system', content: 'top', timestamp: 0 },
    { role: 'user', content: 'hi', timestamp: 0 },
    { role: 'system', content: 'later rule', timestamp: 0 },
  ])
  assert.equal(converted.systemPrompt, 'top')
  assert.deepEqual(converted.messages[1], {
    role: 'user',
    content_items: [{ type: 'text.done', text: '<system-reminder>\nlater rule\n</system-reminder>' }],
  })
})

test('toMmspMessages：图片转 data URL；转义 </system-reminder>', () => {
  const converted = toMmspMessages([
    { role: 'user', content: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }], timestamp: 0 },
    { role: 'system', content: 'x</system-reminder>y', timestamp: 0 },
  ])
  assert.deepEqual(converted.messages[0].content_items, [{ type: 'image_url.done', image_url: 'data:image/png;base64,QUJD' }])
})

test('buildMmspBody：tools / thinking / maxTokens / temperature', () => {
  const body = buildMmspBody({
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    options: { maxTokens: 512, temperature: 0.3, reasoning: 'medium' },
    tools: [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } }],
  })
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.config.max_tokens, 512)
  assert.equal(body.config.temperature, 0.3)
  assert.equal(body.config.thinking_level, 'medium')
  assert.deepEqual(body.config.tools, [{ name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: {} } }])
  assert.equal(body.config.tool_choice, 'auto')
})

test('buildMmspBody：off/minimal 思考档位映射', () => {
  assert.equal(buildMmspBody({ model: 'm', messages: [], options: { reasoning: 'off' } }).config.thinking_level, 'none')
  assert.equal(buildMmspBody({ model: 'm', messages: [], options: { reasoning: 'minimal' } }).config.thinking_level, 'low')
  assert.equal(buildMmspBody({ model: 'm', messages: [], options: {} }).config.thinking_level, undefined)
})

test('createSseEventIterator：跨块边界与 CRLF', async () => {
  const events = await collect([
    'data: {"content_items":[{"type":"text.delta","text":"He',
    'llo"}]}\r\n\r\n',
    'data: {"event_type":"stop","content_items":[],"finish_reason":"stop","usage_metadata":{"prompt_tokens":3,"cached_tokens":0,"thoughts_tokens":null,"response_tokens":2}}\n\n',
  ])
  assert.equal(events.length, 2)
  assert.equal(events[0].content_items[0].text, 'Hello')
  assert.equal(events[1].finish_reason, 'stop')
})

test('createEventTranslator：文本 delta+done、stop 收尾', () => {
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'deepseek-flash' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  translator.consume({ role: 'assistant', event_type: 'delta', content_items: [{ type: 'text.delta', text: '你' }] })
  translator.consume({ role: 'assistant', event_type: 'delta', content_items: [{ type: 'text.delta', text: '好' }] })
  translator.consume({ role: 'assistant', event_type: 'delta', content_items: [{ type: 'text.done', text: '你好' }] })
  const stop = translator.consume({
    role: 'assistant',
    event_type: 'stop',
    content_items: [],
    finish_reason: 'stop',
    usage_metadata: { prompt_tokens: 5, cached_tokens: 0, thoughts_tokens: null, response_tokens: 2 },
  })
  assert.equal(translator.stopped, true)
  const finished = translator.finish()
  assert.equal(finished.finishReason, 'stop')
  assert.deepEqual(events.map(event => event.type), ['text_start', 'text_delta', 'text_delta', 'text_end'])
  assert.equal(events[3].content, '你好')
  assert.deepEqual(partial.content, [{ type: 'text', text: '你好' }])
})

test('createEventTranslator：只发 done 也能补齐 start/end', () => {
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'm' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  translator.consume({ content_items: [{ type: 'text.done', text: 'only done' }] })
  translator.consume({ event_type: 'stop', content_items: [], finish_reason: 'stop', usage_metadata: null })
  translator.finish()
  assert.deepEqual(events.map(event => event.type), ['text_start', 'text_end'])
  assert.equal(events[1].content, 'only done')
})

test('createEventTranslator：工具调用 delta+done 拼接 JSON', () => {
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'm' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  translator.consume({ content_items: [{ type: 'tool_call.delta', name: 'get_weather', tool_call_id: 'c1', arguments: '{"city":' }] })
  translator.consume({ content_items: [{ type: 'tool_call.delta', name: 'get_weather', tool_call_id: 'c1', arguments: '"SZ"}' }] })
  translator.consume({ content_items: [{ type: 'tool_call.done', name: 'get_weather', tool_call_id: 'c1', arguments: '{"city":"SZ"}' }] })
  const finished = translator.finish()
  assert.equal(finished.finishReason, '')
  const toolEvent = events.find(event => event.type === 'toolcall_end')
  assert.deepEqual(toolEvent.toolCall, { type: 'toolCall', id: 'c1', name: 'get_weather', arguments: { city: 'SZ' } })
  assert.deepEqual(events.map(event => event.type), ['toolcall_start', 'toolcall_delta', 'toolcall_delta', 'toolcall_end'])
})

test('createEventTranslator：真实回放——后续 tool_call.delta 的 id 是空串（上游只发一次 id）', () => {
  // 2026-12-11 go.penguin.ooo 实测事件的截取：首个 delta 才带 tool_call_id。
  const wire = [
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'thinking.delta', thinking: 'The user wants weather in Shenzhen. Call tool.' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: 'get_weather', arguments: '', tool_call_id: 'call_00_jjxcg41fnwqy8bj9v461euzf' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: '{"', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: 'city', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: '": ', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: '"', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: 'Shenzhen', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: '"', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.delta', name: '', arguments: '}', tool_call_id: '' }] },
    { role: 'assistant', event_type: 'delta', content_items: [{ type: 'tool_call.done', name: 'get_weather', arguments: '{"city": "Shenzhen"}', tool_call_id: 'call_00_jjxcg41fnwqy8bj9v461euzf' }] },
    { role: 'assistant', event_type: 'stop', content_items: [], finish_reason: 'stop', usage_metadata: { prompt_tokens: 256, cached_tokens: 256, thoughts_tokens: 11, response_tokens: 41 } },
  ]
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'deepseek-flash' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  for (const event of wire) translator.consume(event)
  const finished = translator.finish()
  const toolCalls = partial.content.filter(block => block.type === 'toolCall')
  assert.equal(toolCalls.length, 1)
  assert.deepEqual(toolCalls[0].arguments, { city: 'Shenzhen' })
  assert.equal(toolCalls[0].argumentsError, undefined)
  assert.deepEqual(partial.content[0], { type: 'thinking', thinking: 'The user wants weather in Shenzhen. Call tool.' })
  // 每个空 id 的 delta 都应归属到同一个工具调用，并被计数（1 + 7 条空 id 增量）。
  assert.equal(events.filter(event => event.type === 'toolcall_delta').length, 8)
  assert.equal(finished.usage.prompt_tokens, 256)
})

test('createEventTranslator：delta 后没有 done 的工具调用不伪装成合法调用', () => {
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'm' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  translator.consume({ content_items: [{ type: 'tool_call.delta', name: 'get_weather', tool_call_id: 'c1', arguments: '{"city":' }] })
  translator.consume({ event_type: 'stop', content_items: [], finish_reason: 'stop', usage_metadata: null })
  translator.finish()
  const block = partial.content.find(item => item.type === 'toolCall')
  assert.deepEqual(block.arguments, {})
  assert.equal(block.argumentsError, 'tool call arguments stream ended before the done item')
})

test('toPiStopReason：未知 finish_reason 不假装正常结束', () => {
  assert.equal(toPiStopReason('unknown'), 'error')
  assert.equal(toPiStopReason(''), 'error')
  assert.equal(toPiStopReason('stop'), 'stop')
})

test('createEventTranslator：思考内容', () => {
  const partial = emptyAssistantMessage({ api: 'mmsp', provider: 'penguin', model: 'm' })
  const events = []
  const translator = createEventTranslator({ partial, push: (event) => events.push(event) })
  translator.consume({ content_items: [{ type: 'thinking.delta', thinking: '想' }] })
  translator.consume({ content_items: [{ type: 'thinking.done', thinking: '想一想' }] })
  translator.finish()
  assert.deepEqual(partial.content, [{ type: 'thinking', thinking: '想一想' }])
  assert.deepEqual(events.map(event => event.type), ['thinking_start', 'thinking_delta', 'thinking_end'])
})

test('usage / stop reason 映射', () => {
  assert.deepEqual(toPiUsage({ prompt_tokens: 100, cached_tokens: 40, response_tokens: 10, thoughts_tokens: 4 }), {
    input: 60,
    output: 14,
    cacheRead: 40,
    cacheWrite: 0,
    totalTokens: 114,
    reasoning: 4,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  })
  assert.deepEqual(toPiUsage({ prompt_tokens: 3, cached_tokens: 0, response_tokens: 2, thoughts_tokens: null }), {
    input: 3,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 5,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  })
  assert.equal(toPiStopReason('tool_call'), 'toolUse')
  assert.equal(toPiStopReason('length'), 'length')
  assert.equal(toPiStopReason(undefined), 'error')
})
