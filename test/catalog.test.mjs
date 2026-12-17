/**
 * 模型目录单测（注入假 fetch，不联网）。
 *
 * 覆盖 `lib/catalog.mjs` 的契约：
 * - 远端 `/models` 的过滤规则（语音/检索/抓取/图片/embedding 不进对话目录）；
 * - 显示名生成与厂商规格（Gemini 1048576 / DeepSeek flash 1048576、v4-pro 393216，output 65536，reasoning true）；
 * - 缺字段降级（缺 id、缺 owned_by、data 不是数组一律不抛）；
 * - TTL 缓存、失败保留上次成功值、从没成功过回退内置兜底清单；
 * - 目录刷新后的选择器侧组成：`snapshot().models` 经 `filterListedModels`
 *   过滤禁用项 —— 就是 `PenguinPiAdapter.listModels`（`super.listModels` → `filterListedModels`）
 *   的完整过滤路径，动态 id 与禁用项都在这条路径上。
 *
 * 运行：node --test --test-isolation=none test/catalog.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CATALOG_MODEL_SPEC,
  CATALOG_TTL_MS,
  createCatalog,
  displayNameFor,
  fetchRemoteCatalog,
  isConversationalModel,
  modelSpecFor,
  parseCatalog,
  remoteToPiModels,
} from '../lib/catalog.mjs'
import { filterListedModels } from '../lib/model-store.mjs'
import { MODELS, REASONING_EFFORTS, THINKING_LEVEL_MAP } from '../lib/models.mjs'

const BASE_URL = 'https://go.penguin.ooo/api/v1'
const KEY = 'ep_live_key'

/**
 * 实测 21 个 id 的代表性集合：7 个非对话项 + 14 个对话项。
 *
 * @type {{ id: string, owned_by?: string }[]}
 */
const UPSTREAM = [
  { id: 'deepseek-flash', owned_by: 'deepseek' },
  { id: 'deepseek-v4-pro', owned_by: 'deepseek' },
  { id: 'deepseek-asr', owned_by: 'deepseek' },
  { id: 'deepseek-fetch', owned_by: 'deepseek' },
  { id: 'deepseek-search', owned_by: 'deepseek' },
  { id: 'deepseek-tts', owned_by: 'deepseek' },
  { id: 'gemini-3.1-flash-image', owned_by: 'gemini' },
  { id: 'gemini-3.8-flash-tts', owned_by: 'gemini' },
  { id: 'gemini-3.1-flash-embedding-001', owned_by: 'gemini' },
  { id: 'gemini-nano-banana-2.1', owned_by: 'gemini' },
  { id: 'gemini-nano-banana-3', owned_by: 'gemini' },
  { id: 'gemini-3.1-flash-lite', owned_by: 'gemini' },
  { id: 'gemini-3.1-pro-preview', owned_by: 'gemini' },
  { id: 'gemini-3.5-flash', owned_by: 'gemini' },
  { id: 'gemini-3.5-flash-lite', owned_by: 'gemini' },
  { id: 'gemini-3.6-flash', owned_by: 'gemini' },
  { id: 'gemini-3.8-flash', owned_by: 'gemini' },
  { id: 'gemini-4-argon', owned_by: 'gemini' },
  { id: 'gemini-4-hydrogen', owned_by: 'gemini' },
]

/** 过滤后应当留下的对话模型。 */
const CHAT_IDS = UPSTREAM
  .map(item => item.id)
  .filter(id => !/(?:-asr|-tts|-fetch|-search|-image)$/.test(id) && !id.includes('embedding') && !/banana/i.test(id))

/** 一条成功的 `/models` 响应。 */
function okJson(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body
    },
    async text() {
      return ''
    },
  }
}

/** 一条失败的响应。 */
function failJson(status, detail = '') {
  return {
    ok: false,
    status,
    async json() {
      return {}
    },
    async text() {
      return detail
    },
  }
}

/** 造一个按调用次数依次返回结果的假 fetch，并记录请求。 */
function fakeFetch(responses) {
  const calls = []
  let index = 0
  const impl = async (url, init) => {
    calls.push({ url, init })
    const next = responses[Math.min(index, responses.length - 1)]
    index += 1
    if (next instanceof Error) throw next
    return next
  }
  impl.calls = calls
  return impl
}

/** handler 需要的目录依赖。 */
function makeCatalog(fetchImpl, overrides = {}) {
  return createCatalog({
    fallbackModels: MODELS,
    resolveApiKey: async () => KEY,
    baseUrl: () => BASE_URL,
    fetchImpl,
    ...overrides,
  })
}

test('过滤规则：语音/检索/抓取/图片/embedding 不算对话模型', () => {
  for (const id of ['deepseek-asr', 'deepseek-tts', 'deepseek-fetch', 'deepseek-search', 'gemini-3.1-flash-image', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-embedding-001']) {
    assert.equal(isConversationalModel(id), false, id)
  }
  for (const id of ['deepseek-flash', 'deepseek-v4-pro', 'gemini-3.1-flash-lite', 'gemini-3.5-flash', 'gemini-4-argon']) {
    assert.equal(isConversationalModel(id), true, id)
  }
  // 非字符串 / 空串一律不是
  assert.equal(isConversationalModel(undefined), false)
  assert.equal(isConversationalModel(42), false)
  assert.equal(isConversationalModel('  '), false)
})

test('显示名按 id 生成', () => {
  assert.equal(displayNameFor('gemini-3.5-flash'), 'Gemini 3.5 Flash')
  // 客户端目录里的官方 label：DeepSeek 带版本号，预览版带括号
  assert.equal(displayNameFor('deepseek-v4-pro'), 'DeepSeek V4 Pro 0813')
  assert.equal(displayNameFor('deepseek-flash'), 'DeepSeek V4.1 Flash')
  assert.equal(displayNameFor('gemini-3.1-pro-preview'), 'Gemini 3.1 Pro (Preview)')
  assert.equal(displayNameFor('gemini-3.5-flash-lite'), 'Gemini 3.5 Flash-Lite')
  assert.equal(displayNameFor('gemini-4-argon'), 'Gemini 4 Argon')
  assert.equal(displayNameFor(''), '')
})

test('parseCatalog：过滤非对话项、去重、owned_by 缺失降级为空串', () => {
  const models = parseCatalog({ object: 'list', data: UPSTREAM })
  assert.deepEqual(models.map(model => model.id), CHAT_IDS)
  assert.equal(models.length, 10)
  assert.deepEqual(models[0], { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', ownedBy: 'deepseek' })

  // 重复 id 只留第一次；缺 owned_by → ''
  const deduped = parseCatalog({ data: [{ id: 'gemini-3.5-flash' }, { id: 'gemini-3.5-flash' }] })
  assert.deepEqual(deduped, [{ id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash', ownedBy: '' }])

  // id 两侧空白先修剪再判定
  assert.deepEqual(parseCatalog({ data: [{ id: ' gemini-3.5-flash ' }] }).map(model => model.id), ['gemini-3.5-flash'])
})

test('parseCatalog：形状不对时返回空数组而不抛', () => {
  assert.deepEqual(parseCatalog(undefined), [])
  assert.deepEqual(parseCatalog(null), [])
  assert.deepEqual(parseCatalog({}), [])
  assert.deepEqual(parseCatalog({ data: 'nope' }), [])
  assert.deepEqual(parseCatalog({ data: [null, 42, { id: 42 }, { id: '' }] }), [])
  // owned_by 不是字符串也降级为空串
  assert.equal(parseCatalog({ data: [{ id: 'deepseek-flash', owned_by: 7 }] })[0].ownedBy, '')
})

test('remoteToPiModels：规格与能力按客户端目录逐 id 对齐', () => {
  const models = remoteToPiModels(parseCatalog({ data: UPSTREAM }))
  const byId = new Map(models.map(model => [model.id, model]))
  for (const model of models) {
    assert.equal(model.reasoning, true)
    assert.equal(model.output, model.id.startsWith('deepseek-') ? 393_216 : 65_536)
  }
  // DeepSeek 上下文是 1,000,000（不是 1,048,576），Gemini 才是 1,048,576
  assert.equal(byId.get('deepseek-flash').context, 1_000_000)
  assert.equal(byId.get('deepseek-v4-pro').context, 1_000_000)
  assert.equal(byId.get('gemini-3.5-flash').context, 1_048_576)
  // 能力：DeepSeek V4 Pro 官方标记 supportsVision:false，其余对话模型吃图
  assert.equal(byId.get('deepseek-v4-pro').vision, false)
  assert.equal(byId.get('deepseek-flash').vision, true)
  assert.equal(byId.get('gemini-3.5-flash').vision, true)
  // 未知厂商回落到保守默认值（既不猜 1M 上下文，也不猜能吃图）
  assert.equal(modelSpecFor('acme-chat-1').context, CATALOG_MODEL_SPEC.context)
  assert.equal(modelSpecFor('acme-chat-1').vision, false)
  // 没有 name 时按 id 现算
  assert.equal(remoteToPiModels([{ id: 'gemini-3.6-flash' }])[0].name, 'Gemini 3.6 Flash')
})

test('fetchRemoteCatalog：请求端点/鉴权头/失败抛 HTTP 细节', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const models = await fetchRemoteCatalog({ apiKey: KEY, baseUrl: BASE_URL, fetchImpl })
  assert.deepEqual(models.map(model => model.id), CHAT_IDS)
  assert.equal(fetchImpl.calls[0].url, `${BASE_URL}/models`)
  assert.equal(fetchImpl.calls[0].init.headers.authorization, `Bearer ${KEY}`)
  assert.equal(typeof fetchImpl.calls[0].init.headers['user-agent'], 'string')

  // 没有 key 时不带 Authorization
  const anon = fakeFetch([okJson({ data: [] })])
  await fetchRemoteCatalog({ apiKey: undefined, baseUrl: BASE_URL, fetchImpl: anon })
  assert.equal(anon.calls[0].init.headers.authorization, undefined)

  // 非 2xx → 抛错（key 验证靠这个报错）
  const failing = fakeFetch([failJson(401, 'invalid key')])
  await assert.rejects(
    fetchRemoteCatalog({ apiKey: KEY, baseUrl: BASE_URL, fetchImpl: failing }),
    /HTTP 401: invalid key/,
  )
})

test('目录：没有 key 时直接用内置兜底清单，且不发请求', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const catalog = makeCatalog(fetchImpl, { resolveApiKey: async () => undefined })
  const snapshot = await catalog.refresh({ force: true })
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(snapshot.source, 'fallback')
  assert.equal(snapshot.fetchedAt, null)
  assert.deepEqual(snapshot.models.map(model => model.id), MODELS.map(model => model.id))
  assert.equal(snapshot.version, 0)
  assert.match(snapshot.error, /API key/)
})

test('目录：有 key 时刷成远端目录（含 gemini），并带 fetchedAt/version', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const catalog = makeCatalog(fetchImpl, { now: () => 1_000 })
  const snapshot = await catalog.refresh({ force: true })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(snapshot.source, 'remote')
  assert.equal(snapshot.fetchedAt, 1_000)
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.error, undefined)
  assert.ok(snapshot.models.some(model => model.id === 'gemini-3.5-flash'))
  assert.ok(!snapshot.models.some(model => model.id === 'deepseek-asr'))
  assert.deepEqual(snapshot.entries[0], { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', ownedBy: 'deepseek' })
})

test('目录：TTL 内不重复请求，force 跳过缓存', async () => {
  let now = 0
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const catalog = makeCatalog(fetchImpl, { now: () => now })

  await catalog.refresh()
  assert.equal(fetchImpl.calls.length, 1)

  now = CATALOG_TTL_MS - 1
  await catalog.refresh()
  assert.equal(fetchImpl.calls.length, 1, 'TTL 内不重拉')

  now = CATALOG_TTL_MS
  await catalog.refresh()
  assert.equal(fetchImpl.calls.length, 2, '超过 TTL 重拉')

  await catalog.refresh({ force: true })
  assert.equal(fetchImpl.calls.length, 3, 'force 跳过 TTL')
})

test('目录：并发刷新共用一次请求', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const catalog = makeCatalog(fetchImpl)
  const [first, second] = await Promise.all([catalog.refresh({ force: true }), catalog.refresh({ force: true })])
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(first.source, 'remote')
  assert.equal(second.source, 'remote')
})

test('目录：失败保留上次成功的远端目录（fetchedAt/version 不动，只记 error）', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM }), new Error('ECONNRESET')])
  let now = 500
  const catalog = makeCatalog(fetchImpl, { now: () => now })
  const ok = await catalog.refresh({ force: true })
  assert.equal(ok.source, 'remote')

  now = 900
  const failed = await catalog.refresh({ force: true })
  assert.equal(failed.source, 'remote')
  assert.equal(failed.fetchedAt, 500)
  assert.equal(failed.version, ok.version)
  assert.equal(failed.error, 'ECONNRESET')
  assert.ok(failed.models.some(model => model.id === 'gemini-3.5-flash'), '上次成功的目录不能被清空')
})

test('目录：从没成功过 + 请求失败 → 回退兜底清单并带 error', async () => {
  const fetchImpl = fakeFetch([failJson(500, 'boom')])
  const catalog = makeCatalog(fetchImpl)
  const snapshot = await catalog.refresh({ force: true })
  assert.equal(snapshot.source, 'fallback')
  assert.equal(snapshot.version, 0)
  assert.match(snapshot.error, /HTTP 500/)
  assert.deepEqual(snapshot.models.map(model => model.id), MODELS.map(model => model.id))
})

test('目录：过滤后为空不覆盖上次成功值', async () => {
  const fetchImpl = fakeFetch([
    okJson({ data: UPSTREAM }),
    okJson({ data: [{ id: 'deepseek-asr' }, { id: 'deepseek-tts' }] }),
  ])
  const catalog = makeCatalog(fetchImpl)
  const ok = await catalog.refresh({ force: true })
  const empty = await catalog.refresh({ force: true })
  assert.equal(empty.source, 'remote')
  assert.equal(empty.version, ok.version)
  assert.equal(empty.fetchedAt, ok.fetchedAt)
  assert.match(empty.error, /没有对话模型/)
  assert.ok(empty.models.some(model => model.id === 'gemini-3.5-flash'))
})

test('目录：凭证解析同步抛错也不会卡死共享刷新句柄', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  let calls = 0
  const catalog = makeCatalog(fetchImpl, {
    resolveApiKey: () => {
      calls += 1
      if (calls === 1) throw new Error('sync boom')
      return Promise.resolve(KEY)
    },
  })
  const failed = await catalog.refresh({ force: true })
  assert.equal(failed.source, 'fallback')
  assert.equal(failed.error, 'sync boom')
  const recovered = await catalog.refresh({ force: true })
  assert.equal(recovered.source, 'remote')
  assert.equal(fetchImpl.calls.length, 1)
})

test('选择器组成：目录含 gemini，被禁用的动态 id 被过滤（listModels 的同一路径）', async () => {
  const fetchImpl = fakeFetch([okJson({ data: UPSTREAM })])
  const catalog = makeCatalog(fetchImpl)
  await catalog.refresh({ force: true })
  // PenguinPiAdapter.listModels = PiAiAdapter 的目录模型 → filterListedModels(禁用清单)
  const listed = filterListedModels(catalog.snapshot().models, [])
  assert.ok(listed.some(model => model.id === 'gemini-3.5-flash'))
  assert.ok(listed.some(model => model.id === 'deepseek-v4-pro'))

  const filtered = filterListedModels(catalog.snapshot().models, ['gemini-3.5-flash', 'deepseek-v4-pro'])
  assert.ok(!filtered.some(model => model.id === 'gemini-3.5-flash'))
  assert.ok(!filtered.some(model => model.id === 'deepseek-v4-pro'))
  assert.ok(filtered.some(model => model.id === 'gemini-3.6-flash'))
})
test('思考档位兜底描述与 THINKING_LEVEL_MAP 对齐', () => {
  assert.ok(REASONING_EFFORTS.efforts.length > 0)
  const ids = REASONING_EFFORTS.efforts.map(effort => effort.id)
  assert.equal(new Set(ids).size, ids.length)
  // 每个档位都必须在 pi-ai 的思考档位表里有非 null 的映射，否则选择器会给出选不了的档位。
  for (const id of ids) assert.equal(typeof THINKING_LEVEL_MAP[id], 'string')
  assert.ok(ids.includes(REASONING_EFFORTS.defaultEffort))
})