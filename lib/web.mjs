/**
 * 同源路由：插件配置卡片 / 输入框徽标的数据入口。
 *
 * GET  /api/penguin/status             端点、凭证与登录态（不泄露值）、当前模型目录与开关状态
 * POST /api/penguin/models             强制刷新对话模型目录（跳过 5 分钟缓存，只读）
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
 * 模型目录不再是写死的常量：远端 `GET /models` 的对话模型由 `lib/catalog.mjs` 缓存，
 * 失败/没 key 时回退内置兜底清单；目录刷新后通过 `onModelsChanged`（宿主侧
 * `llm/models-updated`）让模型选择器重读。
 *
 * @module dsh-penguin-connect/web
 */

import {
  authFile,
  clearPluginApiKey,
  credentialsFile,
  describeCredential,
  resolveApiKey as resolveApiKeySync,
  writePluginApiKey,
} from './auth.mjs'
import { createAccountReader } from './account.mjs'
import { createCatalog, fetchRemoteCatalog } from './catalog.mjs'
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
 * 取本请求要用的目录对象。
 *
 * 入口（index.mjs）会传一个长期持有的 `catalog`（带缓存与启动刷新）；单测里只给
 * `baseUrl`/`resolveApiKey` 时临时造一个同样的目录，行为一致（此时只读快照即兜底清单，
 * 只有显式刷新才会发请求）。
 *
 * @param {object} deps - 见 {@link registerPenguinRoutes}。
 * @returns {{ snapshot: () => object, refresh: (options?: { force?: boolean }) => Promise<object> }}
 */
function catalogOf(deps) {
  if (typeof deps.catalog?.snapshot === 'function' && typeof deps.catalog?.refresh === 'function') {
    return deps.catalog
  }
  return createCatalog({
    fallbackModels: MODELS,
    resolveApiKey: () => deps.resolveApiKey(),
    baseUrl: deps.baseUrl,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  })
}

/**
 * 发一条最小 MMSP 请求验证通路（stream:false 语义，但 MMSP 只有流式接口）。
 * 只取首段文本，收到就中止，不等待 token 结束。
 */
async function testStream({ baseUrl, apiKey, model, fetchImpl }) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/stream`
  // origin 头按 baseUrl 推导（与 lib/api.mjs 的 originOf 同口径）：换中继时不能还带着旧域名。
  let origin = 'https://go.penguin.ooo'
  try {
    origin = new URL(baseUrl).origin
  } catch {
    // 非法 baseUrl 交给 fetch 报错；这里用默认值兜住请求头。
  }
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
        origin,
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
 * - `models[]` 是**当前目录**（远端或兜底）每项带 `disabled`，外加 `enabledCount` / `totalCount`；
 * - `catalogSource: 'remote' | 'fallback'`、`catalogFetchedAt`（从没拉成功就是 null）。
 *
 * @param {object} deps - 见 {@link registerPenguinRoutes}。
 * @returns {Record<string, unknown>}
 */
export function buildStatus(deps) {
  const keyName = deps.apiKeyEnv?.() || 'PENGUINGO_API_KEY'
  const credential = describeCredential({ apiKeyEnv: keyName })
  const session = readSessionStatus()
  const disabled = readDisabledModels()
  const snapshot = catalogOf(deps).snapshot()
  const models = snapshot.models.map(model => ({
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
    baseUrl: deps.baseUrl(),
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
    catalogSource: snapshot.source,
    catalogFetchedAt: snapshot.fetchedAt,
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
    // 同源闸：状态里虽然不含 key/cookie 的值，但有本机绝对路径、baseUrl 与掩码前缀，
    // 本机任意进程/DNS-rebinding 页面都不该读得到。
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    sendJson(res, 200, buildStatus(deps))
  }
}

/**
 * 强制刷新目录，并在目录确实变化时通知宿主重读模型选择器。
 *
 * 通知走宿主 0.2.x 的既有约定 `llm/models-updated(provider)`（与 `dsh-raccoon-connect`
 * 同口径）：`PiAiAdapter` 的快照按 profiles 身份记忆，入口侧的 `invalidate()` 换掉
 * profiles 之后，选择器要靠这条事件才会重新 `listModels()`。
 *
 * @param {object} deps - 见 {@link registerPenguinRoutes}。
 * @returns {Promise<object>} 刷新后的目录快照。
 */
async function refreshCatalogAndNotify(deps) {
  const catalog = catalogOf(deps)
  const before = catalog.snapshot().version
  const snapshot = await catalog.refresh({ force: true })
  if (snapshot.version !== before) deps.onModelsChanged?.()
  return snapshot
}

/** POST /api/penguin/models —— 目录刷新按钮：强制跳过 TTL 缓存。 */
export function createModelsHandler(deps) {
  return async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    // 这条路由会打上游（免费但真实），闸门必须和别的写路由一致：否则任意页面
    // 都能用一张表单 POST 逼本机插件反复拉目录。
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'request-not-trusted' })
      return
    }
    const snapshot = await refreshCatalogAndNotify(deps)
    sendJson(res, 200, {
      ok: snapshot.error === undefined,
      source: snapshot.source,
      fetchedAt: snapshot.fetchedAt,
      count: snapshot.entries.length,
      models: snapshot.entries,
      ...(snapshot.error === undefined ? {} : { error: snapshot.error }),
    })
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
    const requested = typeof parsed?.model === 'string' && parsed.model !== ''
      ? parsed.model
      : catalogOf(deps).snapshot().models[0]?.id ?? MODELS[0].id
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
      // 余额来源可能是这把 key：缓存必须一起丢，否则卡片还会显示上一把 key 的余额。
      deps.accountReader?.invalidate()
      sendJson(res, 200, { ok: true, cleared: true, status: buildStatus(deps) })
      return
    }
    const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
    if (apiKey === '') {
      sendJson(res, 400, { ok: false, error: 'expected {"apiKey": string} or {"clear": true}' })
      return
    }
    try {
      await fetchRemoteCatalog({ baseUrl: deps.baseUrl(), apiKey, fetchImpl: deps.fetchImpl ?? fetch })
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
    // 新 key 可能对应一份新目录（不同账号/套餐的可见模型不同）：存完立刻重拉一次。
    await refreshCatalogAndNotify(deps)
    // 同一把 key 也换了余额来源：账户缓存作废，卡片刷新就能看到新账户的余额。
    deps.accountReader?.invalidate()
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
export function createEnabledModelsHandler(deps = {}) {
  return async (req, res) => {
    // 与 codearts 的 GET 一样带同源闸：跨域页面不该读到本机模型开关清单。
    if (!localSameOrigin(req)) {
      sendJson(res, 403, { error: 'request-not-trusted' })
      return
    }
    // 目录来自当前快照（远端或兜底），逐行开关对动态 id 同样有效。
    const catalogModels = catalogOf(deps).snapshot().models
    if (req.method === 'GET') {
      sendJson(res, 200, { selection: selectionOf(catalogModels, readDisabledModels()) })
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
    const known = new Set(catalogModels.map(model => model.id))
    const disabled = enabledModels.length === 0
      ? []
      : [
        ...catalogModels.filter(model => !enabled.has(model.id)).map(model => model.id),
        // 目录暂时没有、但之前被禁用的 id（例如远端刷新失败回退到兜底清单时）原样保留，
        // 否则一次勾选就会把动态模型静默重新启用。
        ...readDisabledModels().filter(id => !known.has(id)),
      ]
    try {
      await writeDisabledModels(disabled)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
      return
    }
    // 禁用只影响选择器：`listModels` 每次现读清单，所以不需要重建 provider，
    // 只要让宿主重读模型目录（`llm/models-updated`）。
    ;(deps.onSelectionChanged ?? deps.onModelsChanged)?.()
    sendJson(res, 200, { selection: selectionOf(catalogModels, readDisabledModels()) })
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
 * @param {object} [deps.catalog] - 入口持有的模型目录（带缓存与启动刷新）；缺省时按兜底清单懒建。
 * @param {() => void} [deps.onModelsChanged] - 目录变化后通知宿主（重建 adapter + `llm/models-updated`）。
 * @param {() => void} [deps.onSelectionChanged] - 仅模型开关变化后通知宿主（不重建 adapter）。
 * @returns {{ accountReader: object }}
 */
export function registerPenguinRoutes(ctx, deps) {
  // 余额用 API key 直接读（`/api/me/by-key`），不必等卡片保存过网页 cookie；
  // 卡片上的 cookie 只补用户名/今日花费。这里用同步解析，读的就是请求路径上的那份凭证。
  const readApiKey = deps.readApiKey ?? (() => resolveApiKeySync({ apiKeyEnv: deps.apiKeyEnv?.() }))
  const accountReader = createAccountReader({
    readApiKey,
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