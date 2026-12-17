/**
 * 模型目录：relay 的 `GET /api/v1/models` 动态目录 + 内置兜底。
 *
 * 响应是 OpenAI 风格（实测 2026-12-11）：
 *   { object: 'list', data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }, …] }
 * 共 21 个 id，**没有任何上下文/输出长度字段**，也没有能力标记。其中一批明显不是对话模型
 * （语音识别/合成、检索、抓取、图片生成、embedding），按 id 后缀与关键字过滤掉。
 *
 * 目录策略：
 * - 有 key 时拉一次远端目录，结果缓存 5 分钟（`CATALOG_TTL_MS`）；
 * - 拉不到（没 key / 网络或 HTTP 失败 / 过滤后为空）**不清空**上一次成功的目录；
 * - 从来没成功过就回退到 `lib/models.mjs` 的内置清单（兜底 2 个 DeepSeek）。
 *
 * @module dsh-penguin-connect/catalog
 */

import { PAGE_UA } from './models.mjs'

/** 目录缓存 TTL：5 分钟内不重复打上游（卡片「刷新目录」按钮用 force 跳过）。 */
export const CATALOG_TTL_MS = 5 * 60_000

/** 列目录的超时：只读接口，15s 足够。 */
export const CATALOG_TIMEOUT_MS = 15_000

/**
 * 远端模型的规格：relay 的 `/models` 不返回 context window / max output / 能力标记，
 * 这里按 PenguinHarness 客户端自带的目录（`library/model/src/model-catalog/catalog.ts`
 * 的 Penguin Go 段，2026-12 读取）填，未知模型才退到厂商前缀的保守值。
 *
 * 关键差异（旧稿把所有模型都当成 1M 上下文 + 支持图片）：
 * - `deepseek-flash` 上下文 1,000,000、接受图片；`deepseek-v4-pro` 上下文 1,000,000、
 *   **不接受图片**（官方目录 `supportsVision: false`）；
 * - Gemini 3.x–4 系统一 1,048,576；
 * - 生图/语音/检索/抓取是工具模型（官方 `tool: true`），不进对话目录。
 *
 * 实际单次输出还会被适配器的 `DEFAULT_MAX_TOKENS`（32768）再压一次。
 *
 * @type {{ context: number, output: number, vision: boolean }}
 */
export const CATALOG_MODEL_SPEC = { context: 262_144, output: 65_536, vision: false }

/** 精确到模型 id 的规格（与客户端目录对齐）。 */
const MODEL_SPECS_BY_ID = {
  'deepseek-flash': { context: 1_000_000, output: 393_216, vision: true },
  'deepseek-v4-pro': { context: 1_000_000, output: 393_216, vision: false },
  'gemini-4-hydrogen': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-4-argon': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.8-flash': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.6-flash': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.5-flash': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.5-flash-lite': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.1-flash-lite': { context: 1_048_576, output: 65_536, vision: true },
  'gemini-3.1-pro-preview': { context: 1_048_576, output: 65_536, vision: true },
}

/** 按 id 前缀覆盖厂商公开规格（context 输入、output 输出、vision 是否吃图）。 */
const MODEL_SPECS_BY_VENDOR = {
  gemini: { context: 1_048_576, output: 65_536, vision: true },
  deepseek: { context: 1_000_000, output: 65_536, vision: true },
}

/**
 * 客户端的显示名（官方目录里的 label），其余由 id 生成。
 * `gemini-3.5-flash-lite` 这类带 `-lite` 的 id，逐段大写会变成 `Flash Lite`。
 */
const MODEL_NAME_BY_ID = {
  'deepseek-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4-pro': 'DeepSeek V4 Pro 0813',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite',
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite',
  'gemini-3.1-pro-preview': 'Gemini 3.1 Pro (Preview)',
}

/**
 * 取一个模型 id 的规格：先匹配精确 id，再匹配厂商前缀，未知厂商回落到保守默认值。
 *
 * @param {unknown} id - 远端模型 id（如 `gemini-3.5-flash`）。
 * @returns {{ context: number, output: number, vision: boolean }}
 */
export function modelSpecFor(id) {
  const value = String(id).toLowerCase()
  const exact = MODEL_SPECS_BY_ID[value]
  if (exact !== undefined) return exact
  const family = value.split('-')[0]
  return MODEL_SPECS_BY_VENDOR[family] ?? CATALOG_MODEL_SPEC
}

/**
 * 非对话模型 id 的判定：语音识别/合成、检索、抓取、图片生成、向量化。
 *
 * 只看 id，不猜能力：这些模型走 MMSP `/stream` 要么直接报错，要么返回的不是对话内容，
 * 列进模型选择器只会让用户选到必然失败的一项。`nano-banana` 是 Gemini 生图模型，
 * id 里没有 `-image`，单独按名字过滤。
 */
const NON_CHAT_MODEL_PATTERNS = [/-asr$/, /-tts$/, /-fetch$/, /-search$/, /-image$/, /embedding/i, /banana/i]

/**
 * 判断一个 id 是否应当出现在对话模型目录里。
 *
 * @param {unknown} id - 远端返回的模型 id。
 * @returns {boolean}
 */
export function isConversationalModel(id) {
  if (typeof id !== 'string') return false
  const value = id.trim()
  if (value === '') return false
  return !NON_CHAT_MODEL_PATTERNS.some(pattern => pattern.test(value))
}

/**
 * 厂商名的固定写法：逐段首字母大写会把 `deepseek` 变成 `Deepseek`，
 * 而选择器/内置兜底清单里用的是 `DeepSeek`。只覆盖已知不一致的前缀。
 */
const VENDOR_NAME_OVERRIDES = { deepseek: 'DeepSeek' }

/**
 * 由 id 生成显示名：`gemini-3.5-flash` → `Gemini 3.5 Flash`，`deepseek-v4-pro` → `DeepSeek V4 Pro`。
 *
 * 远端不给 display name，全小写连字符的 id 在选择器里太难读；逐段首字母大写即可，
 * 数字段（`3.5`、`v4`）原样保留。
 *
 * @param {string} id - 模型 id。
 * @returns {string}
 */
export function displayNameFor(id) {
  const value = String(id)
  const known = MODEL_NAME_BY_ID[value.toLowerCase()]
  if (known !== undefined) return known
  return value
    .split('-')
    .filter(part => part !== '')
    .map((part, index) => {
      if (index === 0 && VENDOR_NAME_OVERRIDES[part.toLowerCase()] !== undefined) {
        return VENDOR_NAME_OVERRIDES[part.toLowerCase()]
      }
      return /^[a-z]/.test(part) ? `${part[0].toUpperCase()}${part.slice(1)}` : part
    })
    .join(' ')
}

/**
 * 解析 `/models` 响应体：过滤非对话项、按首次出现顺序去重、缺字段降级。
 *
 * 任何一层缺失都返回空数组而不是抛出，由调用方决定是否兜底。
 *
 * @param {unknown} payload - 已 JSON 解析的响应体。
 * @returns {{ id: string, name: string, ownedBy: string }[]}
 */
export function parseCatalog(payload) {
  const data = Array.isArray(payload?.data) ? payload.data : []
  const seen = new Set()
  const models = []
  for (const item of data) {
    const rawId = item?.id
    if (typeof rawId !== 'string') continue
    const id = rawId.trim()
    if (!isConversationalModel(id) || seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      name: displayNameFor(id),
      ownedBy: typeof item?.owned_by === 'string' ? item.owned_by : '',
    })
  }
  return models
}

/**
 * 拉一次远端对话模型目录。
 *
 * @param {object} input
 * @param {string | undefined} input.apiKey - 缺失时只发不带 Authorization 的请求（relay 会 401）。
 * @param {string} input.baseUrl - 形如 `https://go.penguin.ooo/api/v1`。
 * @param {typeof fetch} [input.fetchImpl] - 注入的 fetch（测试用）。
 * @param {AbortSignal} [input.signal] - 外部取消信号；缺省用 15s 超时。
 * @returns {Promise<{ id: string, name: string, ownedBy: string }[]>}
 */
export async function fetchRemoteCatalog({ apiKey, baseUrl, fetchImpl = fetch, signal } = {}) {
  const endpoint = `${String(baseUrl ?? '').replace(/\/+$/, '')}/models`
  const response = await fetchImpl(endpoint, {
    headers: {
      accept: 'application/json',
      'user-agent': PAGE_UA,
      ...(typeof apiKey !== 'string' || apiKey === '' ? {} : { authorization: `Bearer ${apiKey}` }),
    },
    signal: signal ?? AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 300)}`}`)
  }
  return parseCatalog(await response.json())
}

/**
 * 目录条目 → pi-ai 模型描述所需的规格字段（选择器、状态卡片、provider 目录共用一套）。
 *
 * @param {readonly { id: string, name?: string }[]} entries - 远端目录条目。
 * @returns {{ id: string, name: string, context: number, output: number, reasoning: boolean, vision: boolean }[]}
 */
export function remoteToPiModels(entries) {
  return entries.map(entry => {
    const spec = modelSpecFor(entry.id)
    return {
      id: entry.id,
      name: entry.name ?? displayNameFor(entry.id),
      context: spec.context,
      output: spec.output,
      reasoning: true,
      vision: spec.vision,
    }
  })
}

/**
 * 目录快照（不改内部状态、不发请求）。
 *
 * @typedef {object} CatalogSnapshot
 * @property {'remote' | 'fallback'} source - 当前目录来自远端还是内置兜底。
 * @property {number | null} fetchedAt - 最近一次成功拉取的时间戳；兜底时为 null。
 * @property {{ id: string, name: string, context: number, output: number, reasoning: boolean }[]} models - 适配器/状态用的模型描述。
 * @property {{ id: string, name: string, ownedBy: string }[]} entries - 带 ownedBy 的目录条目（卡片列目录用）。
 * @property {number} version - 远端目录的**模型集合**每变一次 +1（重复拉到同一份目录不抬版本）；适配器按它重建 profiles。
 * @property {string} [error] - 最近一次刷新失败的原因（成功时不存在）。
 */

/**
 * 创建一个带 TTL 缓存与兜底的目录对象。
 *
 * @param {object} input
 * @param {readonly { id: string, name: string, context: number, output: number, reasoning: boolean }[]} input.fallbackModels - 内置兜底清单。
 * @param {() => Promise<string | undefined>} input.resolveApiKey - 每次刷新现读凭证。
 * @param {() => string} input.baseUrl - 每次刷新现读端点。
 * @param {typeof fetch} [input.fetchImpl] - 注入的 fetch（测试用）。
 * @param {number} [input.ttlMs] - 缓存 TTL。
 * @param {() => number} [input.now] - 时钟（测试用）。
 * @param {{ warn?: (message: string) => void }} [input.logger] - 失败只记日志，不打断宿主。
 * @returns {{
 *   snapshot: () => CatalogSnapshot,
 *   refresh: (options?: { force?: boolean }) => Promise<CatalogSnapshot>,
 * }}
 */
export function createCatalog({
  fallbackModels,
  resolveApiKey,
  baseUrl,
  fetchImpl = fetch,
  ttlMs = CATALOG_TTL_MS,
  now = () => Date.now(),
  logger,
}) {
  /** 上一次成功的远端条目；null = 从没成功过（走兜底）。 */
  let remoteEntries = null
  /** 上一次成功目录的 id 签名：只有模型集合真的变了才抬 `version`。 */
  let remoteSignature
  let remoteFetchedAt = null
  let version = 0
  /** 上一次尝试的时间（成功/失败都算），用于 TTL 与「失败不在 5 分钟内反复重试」。 */
  let lastAttemptAt
  let lastError
  /** 并发刷新共用同一个 Promise，避免连点刷新打出一串请求。 */
  let inflight = null

  const withError = snapshot => (lastError === undefined ? snapshot : { ...snapshot, error: lastError })

  const fallbackSnapshot = () => withError({
    source: 'fallback',
    fetchedAt: null,
    models: fallbackModels.map(model => ({ ...model })),
    entries: fallbackModels.map(model => ({ id: model.id, name: model.name, ownedBy: '' })),
    version,
  })

  const snapshot = () => (remoteEntries === null
    ? fallbackSnapshot()
    : withError({
      source: 'remote',
      fetchedAt: remoteFetchedAt,
      models: remoteToPiModels(remoteEntries),
      entries: remoteEntries.map(entry => ({ ...entry })),
      version,
    }))

  /** 远端目录成功 → 记为当前目录；过滤后为空时保留上一次成功值。 */
  const accept = (entries) => {
    if (entries.length === 0) {
      lastError = '远端目录里没有对话模型'
      return snapshot()
    }
    // 同一份目录再拉一次不该让适配器重建 profiles、也不该惊动宿主重读选择器；
    // `fetchedAt` 仍然更新（它表示「最近一次成功拉取」，不是「最近一次变更」）。
    const signature = entries.map(entry => entry.id).join('\n')
    if (signature !== remoteSignature) {
      remoteSignature = signature
      version += 1
    }
    remoteEntries = entries
    remoteFetchedAt = now()
    lastError = undefined
    return snapshot()
  }

  const refresh = async ({ force = false } = {}) => {
    if (!force && lastAttemptAt !== undefined && now() - lastAttemptAt < ttlMs) return snapshot()
    if (inflight !== null) return inflight
    lastAttemptAt = now()
    const run = (async () => {
      try {
        const apiKey = await resolveApiKey()
        if (typeof apiKey !== 'string' || apiKey === '') {
          lastError = '未配置 API key'
          return snapshot()
        }
        return accept(await fetchRemoteCatalog({ apiKey, baseUrl: baseUrl(), fetchImpl }))
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        logger?.warn?.(`dsh-penguin-connect: 模型目录刷新失败：${lastError}`)
        return snapshot()
      }
    })()
    inflight = run
    // 在 Promise 结算后清掉共享句柄。用 `then` 而不是 `finally`：凭证解析若同步抛错，
    // 上面的 async 体不会挂起，`finally` 会在 `inflight = run` 之前就执行，句柄就永远清不掉。
    const release = () => { if (inflight === run) inflight = null }
    run.then(release, release)
    return run
  }

  return { snapshot, refresh }
}