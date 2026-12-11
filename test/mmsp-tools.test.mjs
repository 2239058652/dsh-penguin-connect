/**
 * Gemini / MMSP 工具 schema 净化单测（纯函数，不联网）。
 *
 * 上游实测（2026-12-11，gemini-4-hydrogen）：schema 里出现 `$defs` / `$ref` /
 * `patternProperties` / `deprecated` 会被 Google 侧直接 400 `Cannot find field`，
 * 整轮报 INVALID_REQUEST。这里锁住净化后的形状。
 *
 * 运行：node --test --test-isolation=none test/mmsp-tools.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMmspBody, sanitizeToolSchema } from '../lib/mmsp.mjs'

const FORBIDDEN = ['$defs', '$ref', '$schema', 'deprecated', 'patternProperties', 'additionalProperties', 'const', 'oneOf', 'allOf']

/** 递归收集对象里出现过的所有 key。 */
function keysOf(value, seen = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, seen)
    return seen
  }
  if (typeof value !== 'object' || value === null) return seen
  for (const [key, child] of Object.entries(value)) {
    seen.add(key)
    keysOf(child, seen)
  }
  return seen
}

test('sanitizeToolSchema：$ref/$defs 内联，禁止关键字全部消失', () => {
  const schema = {
    type: 'object',
    properties: {
      query: { $ref: '#/$defs/Query' },
      advanced: { $ref: '#/$defs/Advanced' },
    },
    required: ['query'],
    $defs: {
      Query: {
        type: 'object',
        properties: {
          text: { type: 'string', deprecated: true },
          mode: { const: 'fast' },
        },
        additionalProperties: false,
      },
      Advanced: {
        type: 'object',
        properties: { nested: { type: 'object', patternProperties: { '^x': { type: 'string' } } } },
      },
    },
  }
  const clean = sanitizeToolSchema(schema)
  const keys = keysOf(clean)
  for (const forbidden of FORBIDDEN) assert.equal(keys.has(forbidden), false, `残留 ${forbidden}`)
  // $ref 的目标被内联后，属性仍然存在
  assert.equal(clean.properties.query.properties.text.type, 'string')
  assert.equal(clean.properties.advanced.type, 'object')
  // const → enum
  assert.deepEqual(clean.properties.query.properties.mode.enum, ['fast'])
})

test('sanitizeToolSchema：oneOf → anyOf、缺 type 的对象补 object、required 只保留存在的属性', () => {
  const schema = {
    properties: {
      choice: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      list: { items: { type: 'string', examples: ['a'] } },
    },
    required: ['choice', 'missing'],
  }
  const clean = sanitizeToolSchema(schema)
  assert.equal(clean.type, 'object')
  assert.equal(Array.isArray(clean.properties.choice.anyOf), true)
  assert.equal(clean.properties.choice.oneOf, undefined)
  assert.deepEqual(clean.required, ['choice'])
  assert.equal(clean.properties.list.items.examples, undefined)
})

test('sanitizeToolSchema：循环 $ref 不递归爆栈', () => {
  const schema = {
    type: 'object',
    properties: { node: { $ref: '#/$defs/Node' } },
    $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } },
  }
  const clean = sanitizeToolSchema(schema)
  assert.equal(clean.properties.node.type, 'object')
})

test('buildMmspBody：发出的 tools 只带白名单关键字', () => {
  const body = buildMmspBody({
    model: 'gemini-4-hydrogen',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    options: { maxTokens: 64, reasoning: 'high' },
    tools: [{
      name: 'probe',
      description: 'probe',
      parameters: {
        type: 'object',
        properties: { server: { type: 'string', deprecated: true } },
        required: ['server'],
        $defs: { X: { type: 'string' } },
      },
    }],
  })
  const keys = keysOf(body.config.tools)
  for (const forbidden of FORBIDDEN) assert.equal(keys.has(forbidden), false, `tools 里残留 ${forbidden}`)
  assert.equal(body.config.tools[0].name, 'probe')
})
test('sanitizeToolSchema：enum 类型按值推断，数字枚举不会被误判成 string', () => {
  assert.equal(sanitizeToolSchema({ enum: ['a', 'b'] }).type, 'string')
  assert.equal(sanitizeToolSchema({ enum: [1, 2] }).type, 'integer')
  assert.equal(sanitizeToolSchema({ enum: [1.5] }).type, 'number')
  assert.equal(sanitizeToolSchema({ enum: [true] }).type, 'boolean')
  assert.equal(sanitizeToolSchema({ enum: ['a', 1] }).type, undefined)
})