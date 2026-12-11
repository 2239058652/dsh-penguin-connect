/**
 * 同源路由：插件配置卡片 / 输入框徽标的数据入口。
 *
 * GET  /api/penguin/status             端点、凭证与登录态（不泄露值）、模型清单与开关状态
 * POST /api/penguin/models             调 relay 的 `/models` 列出远端模型（只读）
 * POST /api/penguin/test               发一条最小 MMSP 请求验证连通性（会消耗极少量额度）
 * POST /api/penguin/key                `{apiKey}` 保存 / `{clear:true}` 清除本机 key
 * POST /api/penguin/session            `{cookie}` 保存 / `{clear:true}` 清除网页 cookie
 * GET  /api/penguin/account            用 cookie 读账户（用户名/会员/余额/今日花费，60s 缓存）
 * GET/POST /api/penguin/enabled-models 模型勾选的读写（形状与 `dsh-codearts-connect` 一致）
 *
 * 写凭证、写开关、读账户、发连通性测试（会消耗额度）以及读模型开关的路由只接受本机
 * 同源请求（Host + Origin 双校验）；写路由还要求 `application/json`。
 * 浏览器侧永远不接触 key/cookie 的值，只看到打码前缀与状态。
 *
 * @module dsh-penguin-connect/web
 */

import {
  authFile,
  clearPluginApiKey,
  credentialsFile,
  describeCredential,
  writePluginApiKey,
} from './auth.mjs'
import { createAccountReader } from './account.mjs'
import { localSameOrigin } from './loopback.mjs'
import { modelsFile, readDisabledModels, writeDisabledModels } from './model-store.mjs'
import { MODELS, PAGE_UA, PROVIDER_DISPLAY_NAME, PROVIDER_ID } from './models.mjs'
import {
  clearSessionCookie,
  normalizeSessionCookie,
  readSessionStatus,
  sessionFile,
  writeSessionCookie,
} from './session.mjs'

export const PENGUIN_STATUS_PATH = '/api/penguin/status'
export const PENGUIN_MODELS_PATH = '/api/penguin/models'
export const PENGUIN_TEST_PATH = '/api/penguin/test'
export const PENGUIN_KEY_PATH = '/api/penguin/key'
export const PENGUIN_SESSION_PATH = '/api/penguin/session'
export const PENGUIN_ACCOUNT_PATH = '/api/penguin/account'
export const PENGUIN_ENABLED_MODELS_PATH = '/api/penguin/enabled-models'

/** 请求体上限：粘一条 key 或 cookie 远远用不到 64KB。 */
const BODY_LIMIT = 64 * 1024

/** 列远端模型的超时：只读接口，15s 足够。 */
const MODELS_TIMEOUT_MS = 15_000

/**
 * 发一条 JSON 响应。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * 读请求体并解析成 JSON；空体当成 `{}`。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJsonBody(req, limit = BODY_LIMIT) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw === '' ? {} : JSON.parse(raw)
}

/**
 * 写请求必须声明 JSON：跨站表单（`text/plain` / `application/x-www-form-urlencoded`）
 * 不需要预检也能发到同源路由，靠 content-type 把它们挡在外面。
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function isJsonRequest(req) {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/**
 * 拉一次远端模型目录（只读 GET，不消耗模型额度）。
 *
 * 卡片保存 key 前的验证也用这条：`/api/v1/models` 免费且校验 key 是否可用。
 *
 * @param {object} input
 * @param {string} input.baseUrl - 形如 `https://go.penguin.ooo/api/v1`。
 * @param {string} input.apiKey
 * @param {typeof fetch} input.fetchImpl
 * @returns {Promise<{ id: string, ownedBy: string }[]>}
 */
async function listUpstreamModels({ baseUrl, apiKey, fetchImpl }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/models`
  const response = await fetchImpl(endpoint, {
    headers: {
      accept: 'application/json',
      'user-agent': PAGE_UA,
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    },
    signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 300)}`}`)
  }
  const body = await response.json()
  const data = Array.isArray(body?.data) ? body.data : []
  return data
    .filter(item => typeof item?.id === 'string')
    .map(item => ({ id: item.id, ownedBy: item.owned_by ?? '' }))
}

/**
 * 发一条最小 MMSP 请求验证通路（stream:false 语义，但 MMSP 只有流式接口）。
 * 只取首段文本，收到就中止，不等待 token 结束。
 */
async function testStream({ baseUrl, apiKey, model, fetchImpl }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/stream`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 20_000)
  const startedAt = Date.now()
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'user-agent': PAGE_UA,
        origin: 'https://go.penguin.ooo',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content_items: [{ type: 'text.done', text: 'ping' }] }],
        config: { max_tokens: 8 },
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 500)}`}`)
    }
    const decoder = new TextDecoder()
    let text = ''
    let ttftMs
    let usage
    for await (const chunk of response.body ?? []) {
      const buffer = decoder.decode(chunk, { stream: true })
      for (const line of buffer.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '') continue
        try {
          const event = JSON.parse(payload)
          for (const item of event.content_items ?? []) {
            if (item?.type === 'text.done' && typeof item.text === 'string') text = item.text
            if (ttftMs === undefined && (item?.type === 'text.delta' || item?.type === 'text.done')) {
              ttftMs = Date.now() - startedAt
            }
          }
          if (event.usage_metadata !== undefined && event.usage_metadata !== null) usage = event.usage_metadata
        } catch {
          // 忽略非 JSON 事件
        }
      }
      if (text.length > 0) break
    }
    return { ok: true, model, text, ttftMs, usage, totalMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/**
 * 用 cookie 验证登录态：`GET /api/session` 通得过才算 cookie 可用。
 *
 * @param {object} input
 * @param {string} input.origin
 * @param {string} input.cookie
 * @param {typeof fetch} input.fetchImpl
 * @returns {Promise<unknown>}
 */
async function verifySession({ origin, cookie, fetchImpl }) {
  const response = await fetchImpl(`${origin}/api/session`, {
    headers: {
      accept: 'application/json',
      cookie,
      referer: `${origin}/`,
      'user-agent': PAGE_UA,
    },
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`)
  }
  return response.json()
}

/**
 * 组装状态文档（卡片与徽标共用）。
 *
 * 契约字段（hub 会读，不要改名）：
 * - `credential.source` 含 `'plugin-file'`，`credential.maskedKey` 是打码前缀；
 * - `session: { configured, expiresAt }`；
 * - `models[]` 每项带 `disabled`，外加 `enabledCount` / `totalCount`。
 *
 * @param {object} deps - 见 {@link registerPenguinRoutes}。
 * @returns {Record<string, unknown>}
 */
export function buildStatus({ baseUrl, apiKeyEnv }) {
  const keyName = apiKeyEnv?.() || 'PENGUINGO_API_KEY'
  const credential = describeCredential({ apiKeyEnv: keyName })
  const session = readSessionStatus()
  const disabled = readDisabledModels()
  const models = MODELS.map(model => ({
    id: model.id,
    name: model.name,
    contextWindow: model.context,
    maxTokens: model.output,
    reasoning: model.reasoning,
    disabled: disabled.includes(model.id),
  }))
  return {
    ok: true,
    provider: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    baseUrl: baseUrl(),
    apiKeyEnv: keyName,
    credentialsFile: credentialsFile(),
    authFile: authFile(),
    sessionFile: sessionFile(),
    modelsFile: modelsFile(),
    credential,
    session,
    models,
    enabledCount: models.filter(model => !model.disabled).length,
    totalCount: models.length,
    protocols: { mmsp: true, openai: false, anthropic: false },
    hint: credential.configured
      ? ''
      : `在卡片里粘贴 Penguin API key（保存到 ${authFile()}），或设置环境变量 ${keyName}`,
  }
}

/**
 * 模型勾选的 selection 文档（形状必须与 `dsh-codearts-connect` 的
 * `/api/codearts/enabled-models` 一致：`{ choices, restricted, writable }`）。
 *
 * @param {readonly { id: string, name: string }[]} models - 完整目录。
 * @param {readonly string[]} disabled - 当前禁用 id。
 * @returns {{ choices: { id: string, name: string, enabled: boolean }[], restricted: boolean, writable: boolean }}
 */
export function selectionOf(models, disabled) {
  const blocked = new Set(disabled)
  return {
    choices: models.map(model => ({ id: model.id, name: model.name, enabled: !blocked.has(model.id) })),
    // 有任何一个被禁用 = 放行范围小于全集（与 codearts 的 restricted 同义）。
    restricted: disabled.length > 0,
    writable: true,
  }
}

/** GET /api/penguin/status */
export function createStatusHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    sendJson(res, 200, buildStatus(deps))
  }
}

/** POST /api/penguin/models */
export function createModelsHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      const apiKey = await deps.resolveApiKey()
      if (apiKey === undefined) throw new Error('未配置 API key')
      const remote = await listUpstreamModels({ baseUrl: deps.baseUrl(), apiKey, fetchImpl: deps.fetchImpl ?? fetch })
      sendJson(res, 200, { ok: true, count: remote.length, models: remote })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }
}

/** POST /api/penguin/test */
export function createTestHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    // 这条路由会真实发一条上游请求（消耗额度），闸门与写凭证的路由一致：
    // 只接受本机同源 + JSON，跨站表单/跨域页面直接挡掉。
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      return
    }
    const parsed = await readJsonBody(req).catch(() => ({}))
    const requested = typeof parsed?.model === 'string' && parsed.model !== '' ? parsed.model : MODELS[0].id
    try {
      const apiKey = await deps.resolveApiKey()
      if (apiKey === undefined) throw new Error('未配置 API key')
      const result = await testStream({
        baseUrl: deps.baseUrl(),
        apiKey,
        model: requested,
        fetchImpl: deps.fetchImpl ?? fetch,
      })
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
    }
  }
}

/**
 * POST /api/penguin/key `{apiKey}` / `{clear:true}`。
 *
 * 保存前用 `GET /api/v1/models` 验一次（免费、不计费）：key 粘错时当场告诉用户，
 * 而不是等他发第一条消息才 401。
 */
export function createKeyHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
      return
    }
    if (body?.clear === true) {
      try {
        await clearPluginApiKey()
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        return
      }
      sendJson(res, 200, { ok: true, cleared: true, status: buildStatus(deps) })
      return
    }
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
    if (apiKey === '') {
      sendJson(res, 400, { ok: false, error: 'expected {"apiKey": string} or {"clear": true}' })
      return
    }
    try {
      await listUpstreamModels({ baseUrl: deps.baseUrl(), apiKey, fetchImpl: deps.fetchImpl ?? fetch })
    } catch (error) {
      sendJson(res, 200, { ok: false, error: `key 验证失败：${error?.message ?? String(error)}` })
      return
    }
    try {
      await writePluginApiKey(apiKey)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      return
    }
    sendJson(res, 200, { ok: true, status: buildStatus(deps) })
  }
}

/**
 * POST /api/penguin/session `{cookie}` / `{clear:true}`。
 *
 * **先验证、后落盘**（与 key 路由同一口径）：用新 cookie 发 `GET /api/session`，
 * 通过才写 `.penguin-session.json`；失败时旧 cookie 原样保留，响应里带回当前状态。
 * 粘错或过期时当场告诉用户，而不是让账户区块一直显示 `—`。
 */
export function createSessionHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
      return
    }
    if (body?.clear === true) {
      try {
        await clearSessionCookie()
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
        return
      }
      deps.accountReader?.invalidate()
      sendJson(res, 200, { ok: true, cleared: true, status: buildStatus(deps) })
      return
    }
    const raw = typeof body?.cookie === 'string' ? body.cookie : ''
    if (raw.trim() === '') {
      sendJson(res, 400, { ok: false, error: 'expected {"cookie": string} or {"clear": true}' })
      return
    }
    let cookie
    try {
      cookie = normalizeSessionCookie(raw)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error?.message ?? String(error) })
      return
    }
    // 先验证、后落盘（与 key 路由一致）：验证失败时磁盘上一个字节都不动，
    // 已有的可用 cookie 不会被一条粘错的输入拿去陪葬。
    try {
      await verifySession({
        origin: deps.accountOrigin ?? 'https://go.penguin.ooo',
        cookie,
        fetchImpl: deps.fetchImpl ?? fetch,
      })
    } catch (error) {
      sendJson(res, 200, {
        ok: false,
        error: `cookie 验证失败：${error?.message ?? String(error)}`,
        // 带回当前状态，卡片直接刷新，而不是停在旧显示上。
        status: buildStatus(deps),
      })
      return
    }
    try {
      await writeSessionCookie(cookie)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      return
    }
    deps.accountReader?.invalidate()
    sendJson(res, 200, { ok: true, status: buildStatus(deps) })
  }
}

/** GET /api/penguin/account */
export function createAccountHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const force = url.searchParams.get('force') === '1'
      sendJson(res, 200, await deps.accountReader.read({ force }))
    } catch (error) {
      sendJson(res, 500, { error: error?.message ?? String(error) })
    }
  }
}

/** GET/POST /api/penguin/enabled-models */
export function createEnabledModelsHandler() {
  return async (req, res) => {
    // 与 codearts 的 GET 一样带同源闸：跨域页面不该读到本机模型开关清单。
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { error: 'request-not-trusted' })
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, { selection: selectionOf(MODELS, readDisabledModels()) })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, { error: 'content-type must be application/json' })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendJson(res, 500, { error: error?.message ?? String(error) })
      return
    }
    const enabledModels = body?.enabledModels
    if (!Array.isArray(enabledModels) || !enabledModels.every(id => typeof id === 'string')) {
      sendJson(res, 400, { error: 'expected {"enabledModels": string[]}' })
      return
    }
    // 白名单入参 → 黑名单落盘：没列进 enabledModels 的已知模型就是禁用。
    // 空数组沿用 codearts 的语义 = 「全部启用」（不是「全部禁用」）。
    const enabled = new Set(enabledModels)
    const disabled = enabledModels.length === 0
      ? []
      : MODELS.filter(model => !enabled.has(model.id)).map(model => model.id)
    try {
      await writeDisabledModels(disabled)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      return
    }
    sendJson(res, 200, { selection: selectionOf(MODELS, readDisabledModels()) })
  }
}

/**
 * 注册配置卡片与徽标所需的路由。
 *
 * @param {object} ctx - 注入了 webServer 的 cordis 上下文。
 * @param {object} deps
 * @param {() => string} deps.baseUrl
 * @param {() => Promise<string | undefined>} deps.resolveApiKey
 * @param {() => string} [deps.apiKeyEnv]
 * @param {typeof fetch} [deps.fetchImpl] - 注入的 fetch（测试用）。
 * @param {() => string | undefined} [deps.readCookie] - 取会话 cookie（测试用）。
 * @param {string} [deps.accountOrigin]
 * @returns {{ accountReader: object }}
 */
export function registerPenguinRoutes(ctx, deps) {
  const accountReader = createAccountReader({
    ...(deps.readCookie === undefined ? {} : { readCookie: deps.readCookie }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    ...(deps.accountOrigin === undefined ? {} : { origin: deps.accountOrigin }),
  })
  const resolved = { ...deps, accountReader }
  const routes = [
    [PENGUIN_STATUS_PATH, createStatusHandler(resolved)],
    [PENGUIN_MODELS_PATH, createModelsHandler(resolved)],
    [PENGUIN_TEST_PATH, createTestHandler(resolved)],
    [PENGUIN_KEY_PATH, createKeyHandler(resolved)],
    [PENGUIN_SESSION_PATH, createSessionHandler(resolved)],
    [PENGUIN_ACCOUNT_PATH, createAccountHandler(resolved)],
    [PENGUIN_ENABLED_MODELS_PATH, createEnabledModelsHandler(resolved)],
  ]
  for (const [path, handler] of routes) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }))
  }
  return { accountReader }
}