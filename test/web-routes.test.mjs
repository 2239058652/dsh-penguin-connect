/**
 * 同源路由的单测（注入假 fetch，不发起任何真实上游请求）。
 *
 * 覆盖文档契约里的形状：
 * - `GET /api/penguin/status`：`credential.source='plugin-file'`、`maskedKey`、
 *   `session.{configured,expiresAt}`、`models[].disabled`、`enabledCount/totalCount`、
 *   `catalogSource`/`catalogFetchedAt`；
 * - `POST /api/penguin/models`：强制刷新目录（跳过 TTL），返回 `{source,fetchedAt,count,models}`；
 * - `GET/POST /api/penguin/enabled-models`：`{selection:{choices,restricted,writable}}`，
 *   与 `dsh-codearts-connect` 同形；动态目录的逐行开关与目录外历史禁用项都按当前目录结算；
 * - `POST /api/penguin/key`、`POST /api/penguin/session`：先验证后落盘、`{clear:true}`、
 *   只接受本机同源 + JSON；验证/落盘失败不破坏已有文件；保存 key 后重拉目录；
 * - `POST /api/penguin/test`：会消耗额度，同样要求同源 + JSON；
 * - `GET /api/penguin/account`：直接透出账户读取器的契约。
 *
 * 运行：node --test --test-isolation=none test/web-routes.test.mjs
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { authFile } from '../lib/auth.mjs'
import { createAccountReader } from '../lib/account.mjs'
import { createCatalog } from '../lib/catalog.mjs'
import { modelsFile } from '../lib/model-store.mjs'
import { MODELS } from '../lib/models.mjs'
import { sessionFile, writeSessionCookie } from '../lib/session.mjs'
import {
  createAccountHandler,
  createEnabledModelsHandler,
  createKeyHandler,
  createModelsHandler,
  createSessionHandler,
  createStatusHandler,
  createTestHandler,
} from '../lib/web.mjs'

const KEY_ENV = 'PENGUINGO_API_KEY'
const ORIGINAL_HOME = process.env.DSH_HOME
const ORIGINAL_KEY = process.env[KEY_ENV]
const BASE_URL = 'https://go.penguin.ooo/api/v1'

after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  if (ORIGINAL_KEY === undefined) delete process.env[KEY_ENV]
  else process.env[KEY_ENV] = ORIGINAL_KEY
})

/** 临时 DSH home；用例结束删目录并恢复环境变量。 */
function temporaryHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-web-'))
  process.env.DSH_HOME = dir
  delete process.env[KEY_ENV]
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
    if (ORIGINAL_KEY === undefined) delete process.env[KEY_ENV]
    else process.env[KEY_ENV] = ORIGINAL_KEY
  })
  return dir
}

/** 让落盘必然失败：把 DSH_HOME 指到「父级是文件」的路径（mkdir 抛 ENOTDIR）。 */
function blockedHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-web-blocked-'))
  writeFileSync(join(dir, 'blocker'), '')
  process.env.DSH_HOME = join(dir, 'blocker', 'home')
  delete process.env[KEY_ENV]
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
    if (ORIGINAL_KEY === undefined) delete process.env[KEY_ENV]
    else process.env[KEY_ENV] = ORIGINAL_KEY
  })
  return dir
}

/** 让删除必然失败：把状态文件路径建成目录（Windows 上 unlink 抛 EPERM）。 */
function removeBlockedHome(t, stateFileName) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-web-unlink-'))
  mkdirSync(join(dir, stateFileName))
  process.env.DSH_HOME = dir
  delete process.env[KEY_ENV]
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
    if (ORIGINAL_KEY === undefined) delete process.env[KEY_ENV]
    else process.env[KEY_ENV] = ORIGINAL_KEY
  })
  return dir
}

/** 造一条请求；`body` 会作为 JSON 请求体喂给 handler。 */
function makeReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  return {
    method,
    url,
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', ...headers },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body))
    },
  }
}

/** 造一条响应，只实现 handler 用到的两个方法。 */
function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
    },
    end(payload) {
      this.body = payload
    },
  }
}

/** 跑一个 handler，返回状态码与解析后的响应体。 */
async function call(handler, req) {
  const res = makeRes()
  await handler(req, res)
  return { status: res.statusCode, body: res.body === '' ? undefined : JSON.parse(res.body) }
}

/** 一条成功的上游响应。 */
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

/** 一条失败的上游响应。 */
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

/** 一条 MMSP 流式响应（testStream 只读首个 text.done 就收工）。 */
function okStream(events) {
  return {
    ok: true,
    status: 200,
    async json() {
      return {}
    },
    async text() {
      return ''
    },
    body: (async function* () {
      for (const event of events) yield Buffer.from(`data: ${JSON.stringify(event)}\n\n`)
    })(),
  }
}

/** 造一个 payload 带 `exp` 的 JWT（不验签，只测解码）。 */
function fakeJwt(expSeconds) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: '1', exp: expSeconds })}.signature`
}

/** 造一个按 URL 分派的假 fetch，并记录调用。 */
function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const key = `${init?.method ?? 'GET'} ${new URL(url).pathname}`
    const handler = routes[key] ?? routes[new URL(url).pathname]
    if (handler === undefined) throw new Error(`unexpected fetch: ${key}`)
    return handler()
  }
  impl.calls = calls
  return impl
}

/** handler 依赖的最小集合。 */
function deps(overrides = {}) {
  return {
    baseUrl: () => BASE_URL,
    apiKeyEnv: () => KEY_ENV,
    resolveApiKey: async () => 'ep_live_key',
    ...overrides,
  }
}

/** 造一个目录对象（注入假 fetch；refresh 由用例或路由显式触发）。 */
function makeCatalog(fetchImpl, resolveApiKey = async () => 'ep_live_key') {
  return createCatalog({
    fallbackModels: MODELS,
    resolveApiKey,
    baseUrl: () => BASE_URL,
    fetchImpl,
  })
}

/** 远端目录里的一批 id：2 个 DeepSeek + 1 个 Gemini + 1 个非对话项。 */
const REMOTE_MODELS = [
  { id: 'deepseek-flash', owned_by: 'deepseek' },
  { id: 'deepseek-v4-pro', owned_by: 'deepseek' },
  { id: 'gemini-3.5-flash', owned_by: 'gemini' },
  { id: 'deepseek-asr', owned_by: 'deepseek' },
]

test('status：契约字段齐全（plugin-file / maskedKey / session / disabled / 计数）', async (t) => {
  temporaryHome(t)
  await import('../lib/auth.mjs').then(({ writePluginApiKey }) => writePluginApiKey('ep_testpref01zzz'))
  await writeSessionCookie(
    `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"exp":1800000000}').toString('base64url')}.sig`,
  )
  writeFileSync(modelsFile(), JSON.stringify({ version: 1, disabledModels: ['deepseek-v4-pro'] }))

  const { status, body } = await call(createStatusHandler(deps()), makeReq())
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.provider, 'penguin')
  assert.equal(body.baseUrl, BASE_URL)
  assert.equal(body.authFile, authFile())
  assert.equal(body.sessionFile, sessionFile())
  assert.equal(body.modelsFile, modelsFile())
  assert.deepEqual(body.credential, {
    configured: true,
    source: 'plugin-file',
    maskedKey: 'ep_test…',
  })
  assert.equal(body.session.configured, true)
  assert.equal(body.session.expiresAt, 1_800_000_000_000)
  assert.equal(body.models.length, 2)
  for (const model of body.models) {
    assert.equal(typeof model.disabled, 'boolean')
  }
  assert.equal(body.models.find(model => model.id === 'deepseek-v4-pro').disabled, true)
  assert.equal(body.enabledCount, 1)
  assert.equal(body.totalCount, 2)
  // 没拉过远端目录（也没传 catalog）：来源是内置兜底。
  assert.equal(body.catalogSource, 'fallback')
  assert.equal(body.catalogFetchedAt, null)
})

test('status：未配置时给出 source=none 与提示', async (t) => {
  temporaryHome(t)
  const { body } = await call(createStatusHandler(deps()), makeReq())
  assert.equal(body.credential.source, 'none')
  assert.equal(body.credential.maskedKey, '')
  assert.match(body.hint, /penguin-auth\.json/)
  assert.equal(body.session.configured, false)
  assert.equal(body.enabledCount, 2)
})

test('enabled-models：GET 形状与 codearts 一致；POST 白名单转换成黑名单落盘', async (t) => {
  temporaryHome(t)
  const handler = createEnabledModelsHandler()

  const initial = await call(handler, makeReq({ method: 'GET' }))
  assert.equal(initial.status, 200)
  assert.deepEqual(initial.body.selection.choices, [
    { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', enabled: true },
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro 0813', enabled: true },
  ])
  assert.equal(initial.body.selection.restricted, false)
  assert.equal(initial.body.selection.writable, true)

  const saved = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: ['deepseek-flash'] },
  }))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.selection.restricted, true)
  assert.deepEqual(saved.body.selection.choices.map(choice => choice.enabled), [true, false])
  const onDisk = JSON.parse((await import('node:fs')).readFileSync(modelsFile(), 'utf8'))
  assert.deepEqual(onDisk.disabledModels, ['deepseek-v4-pro'])

  // 空数组 = 全部启用（与 codearts 语义一致）
  const reset = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: [] },
  }))
  assert.equal(reset.body.selection.restricted, false)
  assert.deepEqual(readEnabled(reset.body), [true, true])
})

/** selection → 每个选项的 enabled。 */
function readEnabled(body) {
  return body.selection.choices.map(choice => choice.enabled)
}

test('enabled-models：跨域与错误 content-type 被拒', async (t) => {
  temporaryHome(t)
  const handler = createEnabledModelsHandler()
  const crossOrigin = await call(handler, makeReq({
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: { enabledModels: [] },
  }))
  assert.equal(crossOrigin.status, 403)

  // GET 也有同源闸（与 codearts 一致）。
  const crossOriginGet = await call(handler, makeReq({
    method: 'GET',
    headers: { origin: 'https://evil.example' },
  }))
  assert.equal(crossOriginGet.status, 403)

  const wrongType = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: { enabledModels: [] },
  }))
  assert.equal(wrongType.status, 415)

  const wrongShape = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: ['x', 1] },
  }))
  assert.equal(wrongShape.status, 400)
})

test('status：目录来自远端时 models 含 gemini，禁用项按当前目录结算', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => okJson({ data: REMOTE_MODELS }) })
  const catalog = makeCatalog(fetchImpl)
  await catalog.refresh({ force: true })
  writeFileSync(modelsFile(), JSON.stringify({ version: 1, disabledModels: ['gemini-3.5-flash'] }))

  const { body } = await call(createStatusHandler(deps({ fetchImpl, catalog })), makeReq())
  assert.equal(body.catalogSource, 'remote')
  assert.equal(typeof body.catalogFetchedAt, 'number')
  assert.equal(body.totalCount, 3)
  assert.deepEqual(body.models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro', 'gemini-3.5-flash'])
  assert.equal(body.models.find(model => model.id === 'gemini-3.5-flash').disabled, true)
  assert.equal(body.enabledCount, 2)
  // 远端目录不返回规格：状态里按厂商公开值填（Gemini 1M / DeepSeek 256K）。
  const gemini = body.models.find(model => model.id === 'gemini-3.5-flash')
  assert.equal(gemini.contextWindow, 1_048_576)
  assert.equal(gemini.maxTokens, 65_536)
  assert.equal(gemini.reasoning, true)
})

test('enabled-models：动态 id 逐行开关生效，目录外的历史禁用项保留', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => okJson({ data: REMOTE_MODELS }) })
  const catalog = makeCatalog(fetchImpl)
  await catalog.refresh({ force: true })
  // 目录外的历史禁用 id（例如上次远端目录里有、这次回退到兜底时留下的）。
  writeFileSync(modelsFile(), JSON.stringify({ version: 1, disabledModels: ['stale-model'] }))

  const notified = []
  const handler = createEnabledModelsHandler(deps({ fetchImpl, catalog, onModelsChanged: () => notified.push(true) }))

  const initial = await call(handler, makeReq({ method: 'GET' }))
  assert.deepEqual(initial.body.selection.choices.map(choice => choice.id), ['deepseek-flash', 'deepseek-v4-pro', 'gemini-3.5-flash'])
  assert.equal(initial.body.selection.restricted, true)

  const saved = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: ['deepseek-flash'] },
  }))
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.selection.choices.map(choice => [choice.id, choice.enabled]), [
    ['deepseek-flash', true],
    ['deepseek-v4-pro', false],
    ['gemini-3.5-flash', false],
  ])
  assert.deepEqual(JSON.parse(readFileSync(modelsFile(), 'utf8')).disabledModels, [
    'deepseek-v4-pro',
    'gemini-3.5-flash',
    'stale-model',
  ])
  // 开关变化后必须通知宿主，否则选择器里被禁用的动态模型不会消失。
  assert.equal(notified.length, 1)

  // 空数组 = 全部启用（与 codearts 语义一致，目录外的历史禁用项也不再保留）。
  await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: [] },
  }))
  assert.deepEqual(JSON.parse(readFileSync(modelsFile(), 'utf8')).disabledModels, [])
})

test('key：保存前用 /models 验证，成功后落 0600 文件并回状态文档', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => okJson({ data: [{ id: 'deepseek-flash' }] }) })
  // 与入口一致：目录刷新的凭证解析走同一份 key 来源，保存后重拉用的是新 key。
  const catalog = makeCatalog(fetchImpl, async () => 'ep_testpref01zzz')
  const notified = []
  const handler = createKeyHandler(deps({ fetchImpl, catalog, onModelsChanged: () => notified.push(true) }))

  const saved = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { apiKey: '  ep_testpref01zzz  ' },
  }))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.status.credential.source, 'plugin-file')
  assert.equal(saved.body.status.credential.maskedKey, 'ep_test…')
  // 两跳上游：保存前验证（免费的 /models）+ 存完立刻重拉目录。
  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer ep_testpref01zzz')
  assert.equal(fetchImpl.calls[1].init.headers.authorization, 'Bearer ep_testpref01zzz')
  // 新 key 拿到了远端目录 → 通知宿主重读选择器。
  assert.equal(notified.length, 1)
  assert.equal(saved.body.status.catalogSource, 'remote')
  assert.equal(existsSync(authFile()), true)

  const cleared = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { clear: true },
  }))
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.status.credential.source, 'none')
  assert.equal(existsSync(authFile()), false)
})

test('key：验证失败不落盘，并把原因回给卡片', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => failJson(401, 'invalid key') })
  const handler = createKeyHandler(deps({ fetchImpl }))
  const result = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { apiKey: 'ep_bad_key' },
  }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.match(result.body.error, /key 验证失败.*HTTP 401/)
  assert.equal(existsSync(authFile()), false)
})

test('key：跨域 / 非 JSON / 空 body 被拒', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({})
  const handler = createKeyHandler(deps({ fetchImpl }))
  assert.equal((await call(handler, makeReq({
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: { apiKey: 'x' },
  }))).status, 403)
  assert.equal((await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: { apiKey: 'x' },
  }))).status, 415)
  assert.equal((await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {},
  }))).status, 400)
  assert.equal(fetchImpl.calls.length, 0)
})

test('session：保存前用 /api/session 验证，成功后落盘并可清除', async (t) => {
  temporaryHome(t)
  const jwt = `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"exp":1800000000}').toString('base64url')}.sig`
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson({ user: { username: '2239058652', membershipTier: 'standard' } }),
  })
  const invalidated = []
  const handler = createSessionHandler(deps({
    fetchImpl,
    accountReader: { invalidate: () => invalidated.push(true) },
  }))

  const saved = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { cookie: jwt },
  }))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.status.session.configured, true)
  assert.equal(saved.body.status.session.expiresAt, 1_800_000_000_000)
  assert.equal(fetchImpl.calls[0].init.headers.cookie, `relay_session=${jwt}`)
  assert.equal(existsSync(sessionFile()), true)
  assert.equal(invalidated.length, 1)

  const cleared = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { clear: true },
  }))
  assert.equal(cleared.body.ok, true)
  assert.equal(cleared.body.status.session.configured, false)
  assert.equal(existsSync(sessionFile()), false)
})

test('session：验证失败不落盘（无旧 cookie 时不留文件），响应带回当前状态', async (t) => {
  temporaryHome(t)
  const jwt = fakeJwt(1_800_000_000)
  const fetchImpl = fakeFetch({ '/api/session': () => failJson(401, 'expired') })
  const handler = createSessionHandler(deps({ fetchImpl }))
  const result = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { cookie: jwt },
  }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.match(result.body.error, /cookie 验证失败.*HTTP 401/)
  // 卡片靠这个 status 刷新，不能停在旧显示上。
  assert.equal(result.body.status.session.configured, false)
  assert.equal(existsSync(sessionFile()), false)
})

test('session：已有可用 cookie 时保存无效 cookie，旧 cookie 与状态都不变', async (t) => {
  temporaryHome(t)
  await writeSessionCookie(fakeJwt(1_800_000_000))
  const before = readFileSync(sessionFile(), 'utf8')
  const fetchImpl = fakeFetch({ '/api/session': () => failJson(401, 'expired') })
  const invalidated = []
  const handler = createSessionHandler(deps({
    fetchImpl,
    accountReader: { invalidate: () => invalidated.push(true) },
  }))
  const result = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { cookie: fakeJwt(1_900_000_000) },
  }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.match(result.body.error, /cookie 验证失败.*HTTP 401/)
  // 旧 cookie 一个字节都不动，状态里仍是「已配置」。
  assert.equal(readFileSync(sessionFile(), 'utf8'), before)
  assert.equal(result.body.status.session.configured, true)
  assert.equal(result.body.status.session.expiresAt, 1_800_000_000_000)
  // 没改成新 cookie，账户缓存不该被清。
  assert.equal(invalidated.length, 0)
})

test('session：形状不对的 cookie 直接 400，不写盘', async (t) => {
  temporaryHome(t)
  const handler = createSessionHandler(deps({ fetchImpl: fakeFetch({}) }))
  const result = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { cookie: 'garbage' },
  }))
  assert.equal(result.status, 400)
  assert.match(result.body.error, /形状不对/)
  assert.equal(existsSync(sessionFile()), false)
})

test('account：只接受本机同源，成功时透出账户契约', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson({ user: { username: '2239058652', membershipTier: 'standard' } }),
    '/api/me/balance': () => okJson({ accountUnits: '12345678900000' }),
    '/api/me/overview': () => okJson({ dailyStats: [], apiKeys: [{ keyPrefix: 'ep_testpref01' }] }),
  })
  const accountReader = createAccountReader({ readCookie: () => 'relay_session=abc', fetchImpl })
  const handler = createAccountHandler({ accountReader })

  const crossOrigin = await call(handler, makeReq({ headers: { origin: 'https://evil.example' } }))
  assert.equal(crossOrigin.status, 403)

  const result = await call(handler, makeReq())
  assert.equal(result.status, 200)
  assert.equal(result.body.configured, true)
  assert.deepEqual(result.body.user, { username: '2239058652', membershipTier: 'standard' })
  assert.equal(result.body.balanceCNY, 12.3456789)
  assert.deepEqual(result.body.apiKeyPrefixes, ['ep_testpref01'])
  assert.equal(typeof result.body.asOf, 'number')
})

test('models：刷新按钮强制拉远端目录，返回来源/时间/条目', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => okJson({ data: REMOTE_MODELS }) })
  const catalog = makeCatalog(fetchImpl)
  const notified = []
  const handler = createModelsHandler(deps({ fetchImpl, catalog, onModelsChanged: () => notified.push(true) }))

  const result = await call(handler, makeReq({ method: 'POST' }))
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.source, 'remote')
  assert.equal(result.body.count, 3, '非对话项 deepseek-asr 被过滤')
  assert.equal(typeof result.body.fetchedAt, 'number')
  assert.deepEqual(result.body.models.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro', 'gemini-3.5-flash'])
  assert.equal(result.body.models[2].name, 'Gemini 3.5 Flash')
  assert.equal(notified.length, 1)

  // 目录没变时再点一次刷新：不重复通知宿主。
  await call(handler, makeReq({ method: 'POST' }))
  assert.equal(notified.length, 1)
})

test('models / status：跨域与 DNS-rebinding 的 Host 被拒', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => okJson({ data: REMOTE_MODELS }) })
  const models = createModelsHandler(deps({ fetchImpl, catalog: makeCatalog(fetchImpl) }))

  const crossOrigin = await call(models, makeReq({ method: 'POST', headers: { origin: 'https://evil.example' } }))
  assert.equal(crossOrigin.status, 403)
  const rebound = await call(models, makeReq({ method: 'POST', headers: { host: 'evil.example:3080', origin: 'http://evil.example:3080' } }))
  assert.equal(rebound.status, 403)
  assert.equal(fetchImpl.calls.length, 0, '被拒的刷新不能打上游')

  const status = createStatusHandler(deps({ fetchImpl }))
  const denied = await call(status, makeReq({ method: 'GET', headers: { origin: 'https://evil.example' } }))
  assert.equal(denied.status, 403)
})

test('enabled-models：只通知选择器（onSelectionChanged），不重建 adapter', async (t) => {
  temporaryHome(t)
  const selection = []
  const rebuilt = []
  const handler = createEnabledModelsHandler(deps({
    onSelectionChanged: () => selection.push(true),
    onModelsChanged: () => rebuilt.push(true),
  }))
  const saved = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: ['deepseek-flash'] },
  }))
  assert.equal(saved.status, 200)
  assert.equal(selection.length, 1)
  assert.equal(rebuilt.length, 0)
})

test('models：远端失败时回退兜底目录，并把原因回给卡片', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({ 'GET /api/v1/models': () => failJson(502, 'bad gateway') })
  const handler = createModelsHandler(deps({ fetchImpl, catalog: makeCatalog(fetchImpl) }))
  const result = await call(handler, makeReq({ method: 'POST' }))
  assert.equal(result.body.ok, false)
  assert.equal(result.body.source, 'fallback')
  assert.equal(result.body.fetchedAt, null)
  assert.equal(result.body.count, 2)
  assert.match(result.body.error, /HTTP 502/)
})

test('test 路由：只在同源 JSON 请求下发上游（会消耗额度）', async (t) => {
  temporaryHome(t)
  const fetchImpl = fakeFetch({
    'POST /api/v1/stream': () => okStream([{ content_items: [{ type: 'text.done', text: 'pong' }] }]),
  })
  const handler = createTestHandler(deps({ fetchImpl }))

  const crossOrigin = await call(handler, makeReq({
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: {},
  }))
  assert.equal(crossOrigin.status, 403)
  assert.equal(fetchImpl.calls.length, 0)

  const wrongType = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: {},
  }))
  assert.equal(wrongType.status, 415)
  assert.equal(fetchImpl.calls.length, 0)

  const ok = await call(handler, makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {},
  }))
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.text, 'pong')
  assert.equal(fetchImpl.calls.length, 1)
})

test('落盘失败：key / session / enabled-models 回 500 + {ok:false,error}', async (t) => {
  blockedHome(t)
  const fetchImpl = fakeFetch({
    'GET /api/v1/models': () => okJson({ data: [{ id: 'deepseek-flash' }] }),
    'GET /api/session': () => okJson({ user: { username: '2239058652' } }),
  })

  const key = await call(createKeyHandler(deps({ fetchImpl })), makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { apiKey: 'ep_live_key' },
  }))
  assert.equal(key.status, 500)
  assert.equal(key.body.ok, false)
  assert.equal(typeof key.body.error, 'string')

  const session = await call(createSessionHandler(deps({
    fetchImpl,
    accountReader: { invalidate: () => undefined },
  })), makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { cookie: fakeJwt(1_800_000_000) },
  }))
  assert.equal(session.status, 500)
  assert.equal(session.body.ok, false)

  const models = await call(createEnabledModelsHandler(), makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { enabledModels: ['deepseek-flash'] },
  }))
  assert.equal(models.status, 500)
  assert.equal(models.body.ok, false)
})

test('清除失败：清除 key 回 500 + {ok:false,error}', async (t) => {
  removeBlockedHome(t, '.penguin-auth.json')
  const result = await call(createKeyHandler(deps()), makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { clear: true },
  }))
  assert.equal(result.status, 500)
  assert.equal(result.body.ok, false)
  assert.equal(typeof result.body.error, 'string')
})

test('清除失败：清除 cookie 回 500 + {ok:false,error}', async (t) => {
  removeBlockedHome(t, '.penguin-session.json')
  const result = await call(createSessionHandler(deps()), makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { clear: true },
  }))
  assert.equal(result.status, 500)
  assert.equal(result.body.ok, false)
  assert.equal(typeof result.body.error, 'string')
})

test('status：错误方法 405', async (t) => {
  temporaryHome(t)
  const result = await call(createStatusHandler(deps()), makeReq({ method: 'POST' }))
  assert.equal(result.status, 405)
})