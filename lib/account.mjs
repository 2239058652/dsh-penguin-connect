/**
 * 账户只读查询：API key 读余额（`/api/me/by-key`） + 网页 cookie 读用户名/今日花费。
 *
 * **余额优先用 API key**：`GET {origin}/api/me/by-key`（Authorization: Bearer）返回
 * `{ balance: { currency, units } }`，units 单位 1e-12 CNY。PenguinHarness 客户端的
 * 余额刷新（`library/model/src/model-balance.ts` 的 `penguin-go` reader）走的就是它，
 * 所以卡片不必再为了看余额而保存网页 cookie。
 *
 * 网页 cookie 只补三项 key 给不出的信息：用户名/会员档、今日花费与请求数、
 * 上游 key 前缀（以及网页上的「Gemini 专用额度」）。它坏了/过期只影响这几项。
 *
 * 金额口径（来自实际抓包）：
 * - `accountUnits` / `todayCostUnits` / `googleCreditUnits` / `balance.units` 都是
 *   **字符串**，单位 `1e-12` CNY：`12345678900000` → ¥12.3456789。
 * - `/api/session` 的 `user.balance` 已经是 CNY，且与上式一致（只作兜底）。
 * - `/api/me/overview` 的 `dailyStats[].cost` 已经是 CNY。
 * - `currency.cnyPerUsd` 只用于展示，**不做换算**。
 *
 * @module dsh-penguin-connect/account
 */

import { PAGE_UA } from './models.mjs'
import { readSessionCookie } from './session.mjs'

/** `accountUnits` 的单位：1e-12 CNY。 */
export const ACCOUNT_UNITS_PER_CNY = 1e12

/** 单条上游请求的超时：8s 是「用户点了刷新愿意等」的上限。 */
export const ACCOUNT_TIMEOUT_MS = 8_000

/** 成功结果的缓存时长。 */
export const ACCOUNT_CACHE_MS = 60_000

/** 网页端 origin（cookie 与 referer 都按它构造）。 */
export const ACCOUNT_ORIGIN = 'https://go.penguin.ooo'

/** 三条只读接口（需要网页 cookie）。 */
const ENDPOINTS = {
  session: '/api/session',
  balance: '/api/me/balance',
  overview: '/api/me/overview',
}

/**
 * 用 API key 读余额的接口：`GET /api/me/by-key`（PenguinHarness 的余额刷新用它）。
 * 响应 `{ balance: { currency, units } }`，units 单位 1e-12 CNY。
 */
export const BALANCE_BY_KEY_PATH = '/api/me/by-key'

/**
 * 单位换算：`accountUnits` → CNY。
 * @param {unknown} units - 字符串或数字；字符串是上游的常态。
 * @returns {number | null}
 */
export function cnyFromUnits(units) {
  if (typeof units !== 'string' && typeof units !== 'number') return null
  const value = typeof units === 'string' ? Number(units.trim()) : units
  if (!Number.isFinite(value)) return null
  return value / ACCOUNT_UNITS_PER_CNY
}

/**
 * 本机今天的日期键（`YYYY-MM-DD`），与 `dailyStats[].date` 对齐。
 *
 * 用本机时区而不是 UTC：网页的时间范围就是按浏览器本地日期切的。
 *
 * @param {number} [now] - 覆盖当前时刻（测试用，epoch ms）。
 * @returns {string}
 */
export function localDateKey(now = Date.now()) {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * 从 `/api/session` 或 `/api/me/overview` 的文档里取用户信息。
 *
 * @param {unknown} doc - 响应体。
 * @returns {{ username: string, membershipTier: string } | null}
 */
export function userOf(doc) {
  const user = doc?.user
  if (user === null || typeof user !== 'object') return null
  const username = typeof user.username === 'string' ? user.username.trim() : ''
  const membershipTier = typeof user.membershipTier === 'string' ? user.membershipTier.trim() : ''
  if (username === '' && membershipTier === '') return null
  return { username, membershipTier }
}

/**
 * 取今天的统计行。
 *
 * @param {unknown} doc - `/api/me/overview` 响应体。
 * @param {string} dateKey - `YYYY-MM-DD`。
 * @returns {{ cost: number | null, requests: number | null }}
 */
export function dailyStatsOf(doc, dateKey) {
  const rows = Array.isArray(doc?.dailyStats) ? doc.dailyStats : []
  const row = rows.find(item => item !== null && typeof item === 'object' && item.date === dateKey)
  if (row === undefined) return { cost: null, requests: null }
  return {
    cost: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : null,
    requests: typeof row.requestCount === 'number' && Number.isFinite(row.requestCount) ? row.requestCount : null,
  }
}

/**
 * 取上游视角的 API key 前缀（`/api/me/overview` 的 `apiKeys[].keyPrefix`）。
 * @param {unknown} doc - `/api/me/overview` 响应体。
 * @returns {string[]}
 */
export function apiKeyPrefixesOf(doc) {
  const rows = Array.isArray(doc?.apiKeys) ? doc.apiKeys : []
  const prefixes = []
  for (const row of rows) {
    const prefix = typeof row?.keyPrefix === 'string' ? row.keyPrefix.trim() : ''
    if (prefix !== '' && !prefixes.includes(prefix)) prefixes.push(prefix)
  }
  return prefixes
}

/**
 * 带 cookie（或 API key）发一条 GET 并解析 JSON。
 *
 * @param {object} input
 * @param {string} input.url
 * @param {Record<string, string>} input.headers
 * @param {typeof fetch} input.fetchImpl
 * @param {number} input.timeoutMs
 * @returns {Promise<unknown>}
 */
async function getJson({ url, headers, fetchImpl, timeoutMs }) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': PAGE_UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`)
  }
  return response.json()
}

/**
 * 用 API key 读余额：`GET /api/me/by-key`（PenguinHarness 的余额刷新走的就是这条）。
 *
 * 响应形状 `{ balance: { currency, units } }`，`units` 是 1e-12 CNY 的整数字符串 ——
 * 与网页 cookie 接口的 `accountUnits` 同一口径。这条接口让余额不再依赖网页 cookie。
 *
 * @param {object} input
 * @param {string} input.apiKey - 对话用的 API key。
 * @param {string} [input.origin]
 * @param {typeof fetch} [input.fetchImpl]
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{ balanceCNY: number, currency: string }>}
 */
export async function readBalanceByKey({
  apiKey,
  origin = ACCOUNT_ORIGIN,
  fetchImpl = fetch,
  timeoutMs = ACCOUNT_TIMEOUT_MS,
}) {
  const doc = await getJson({
    url: `${origin}${BALANCE_BY_KEY_PATH}`,
    headers: { authorization: `Bearer ${apiKey}`, referer: `${origin}/` },
    fetchImpl,
    timeoutMs,
  })
  const wallet = doc !== null && typeof doc === 'object' ? doc.balance : undefined
  const balanceCNY = cnyFromUnits(wallet?.units)
  if (balanceCNY === null) throw new Error('余额响应里没有 balance.units')
  const currency = typeof wallet?.currency === 'string' && wallet.currency !== '' ? wallet.currency : 'CNY'
  return { balanceCNY, currency }
}

/**
 * 构造账户读取器。
 *
 * 两个数据源：
 * - **API key**（`/api/me/by-key`）：余额，不需要网页 cookie，是卡片上的主来源；
 * - **网页 cookie**（`/api/session`、`/api/me/balance`、`/api/me/overview`）：用户名、
 *   会员档、今日花费、Gemini 专用额度、上游 key 前缀 —— 只有它才给得出这些。
 *
 * 一个插件实例一个：缓存与「上次成功值」都是实例状态。
 *
 * @param {object} [options]
 * @param {() => string | undefined} [options.readCookie] - 取当前 cookie（默认读会话文件）。
 * @param {() => string | undefined} [options.readApiKey] - 取当前 API key（默认不读）。
 * @param {typeof fetch} [options.fetchImpl] - 注入的 fetch（测试用）。
 * @param {string} [options.origin] - 上游 origin。
 * @param {number} [options.timeoutMs] - 单条请求超时。
 * @param {number} [options.ttlMs] - 成功结果的缓存时长。
 * @param {() => number} [options.now] - 当前时刻（测试用）。
 * @returns {{
 *   read: (options?: { force?: boolean }) => Promise<object>,
 *   invalidate: () => void,
 * }}
 */
export function createAccountReader({
  readCookie = () => readSessionCookie(),
  readApiKey = () => undefined,
  fetchImpl = fetch,
  origin = ACCOUNT_ORIGIN,
  timeoutMs = ACCOUNT_TIMEOUT_MS,
  ttlMs = ACCOUNT_CACHE_MS,
  now = Date.now,
} = {}) {
  /** 上一次成功的字段；失败时保留。 */
  const snapshot = {
    user: null,
    balanceCNY: null,
    balanceSource: null,
    googleCreditCNY: null,
    todayCostCNY: null,
    todayRequests: null,
    apiKeyPrefixes: [],
    asOf: 0,
  }
  /** 上一次**尝试**的时刻：失败也刷新它，避免每次打开卡片都重撞上游。 */
  let attemptedAt = 0
  let lastError
  let inFlight

  const emptyDoc = () => ({
    configured: false,
    user: null,
    balanceCNY: null,
    balanceSource: null,
    googleCreditCNY: null,
    todayCostCNY: null,
    todayRequests: null,
    apiKeyPrefixes: [],
    asOf: 0,
  })

  const currentDoc = () => ({
    configured: true,
    user: snapshot.user,
    balanceCNY: snapshot.balanceCNY,
    balanceSource: snapshot.balanceSource,
    googleCreditCNY: snapshot.googleCreditCNY,
    todayCostCNY: snapshot.todayCostCNY,
    todayRequests: snapshot.todayRequests,
    apiKeyPrefixes: [...snapshot.apiKeyPrefixes],
    asOf: snapshot.asOf,
    ...(lastError === undefined ? {} : { error: lastError }),
  })

  /** 只有 cookie 才读得到的那几项（清掉 cookie 时它们必须一起消失）。 */
  const resetCookieFields = () => {
    snapshot.user = null
    snapshot.googleCreditCNY = null
    snapshot.todayCostCNY = null
    snapshot.todayRequests = null
    snapshot.apiKeyPrefixes = []
  }

  const resetAll = () => {
    resetCookieFields()
    snapshot.balanceCNY = null
    snapshot.balanceSource = null
    snapshot.asOf = 0
    lastError = undefined
    attemptedAt = 0
  }

  /**
   * 拉一轮账户数据：key 走 by-key 余额，cookie 走三条网页接口。
   * 失败不清空上次成功的值，只记一条合并后的原因。
   */
  const fetchAll = async ({ cookie, apiKey }) => {
    /** @type {{ path: string, run: () => Promise<unknown>, kind: 'session' | 'balance' | 'overview' | 'by-key' }[]} */
    const tasks = []
    if (cookie !== undefined) {
      tasks.push({ path: ENDPOINTS.session, kind: 'session', run: () => getJson({ url: `${origin}${ENDPOINTS.session}`, headers: { cookie, referer: `${origin}/` }, fetchImpl, timeoutMs }) })
      tasks.push({ path: ENDPOINTS.balance, kind: 'balance', run: () => getJson({ url: `${origin}${ENDPOINTS.balance}`, headers: { cookie, referer: `${origin}/` }, fetchImpl, timeoutMs }) })
      tasks.push({ path: ENDPOINTS.overview, kind: 'overview', run: () => getJson({ url: `${origin}${ENDPOINTS.overview}`, headers: { cookie, referer: `${origin}/` }, fetchImpl, timeoutMs }) })
    }
    if (apiKey !== undefined) {
      tasks.push({ path: BALANCE_BY_KEY_PATH, kind: 'by-key', run: () => getJson({ url: `${origin}${BALANCE_BY_KEY_PATH}`, headers: { authorization: `Bearer ${apiKey}`, referer: `${origin}/` }, fetchImpl, timeoutMs }) })
    }

    const settled = await Promise.allSettled(tasks.map(task => task.run()))
    const docs = new Map()
    const failures = []
    settled.forEach((result, index) => {
      const task = tasks[index]
      if (result.status === 'fulfilled') {
        docs.set(task.kind, result.value)
        return
      }
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
      failures.push(`${task.path}: ${reason}`)
    })

    const overviewDoc = docs.get('overview')
    const sessionDoc = docs.get('session')
    const balanceDoc = docs.get('balance')
    const byKeyDoc = docs.get('by-key')

    // 用户信息：overview 先填、session 覆盖（session 是账户页的权威来源）。
    if (overviewDoc !== undefined) {
      const fromOverview = userOf(overviewDoc)
      if (fromOverview !== null) snapshot.user = fromOverview
    }
    if (sessionDoc !== undefined) {
      const fromSession = userOf(sessionDoc)
      if (fromSession !== null) snapshot.user = fromSession
    }

    // 余额：API key 的 by-key 是主来源（不受 cookie 过期影响），cookie 接口次之，
    // `/api/session` 的 user.balance 再兜底。
    const byKeyBalance = byKeyDoc !== undefined ? cnyFromUnits(byKeyDoc?.balance?.units) : null
    if (byKeyBalance !== null) {
      snapshot.balanceCNY = byKeyBalance
      snapshot.balanceSource = 'key'
    } else if (balanceDoc !== undefined) {
      const fromUnits = cnyFromUnits(balanceDoc?.accountUnits)
      if (fromUnits !== null) {
        snapshot.balanceCNY = fromUnits
        snapshot.balanceSource = 'cookie'
      }
    }
    if (balanceDoc !== undefined) {
      // 网页上的「Gemini 专用额度」：Gemini 系模型优先从这个池子扣，与通用余额分开。
      const googleCredit = cnyFromUnits(balanceDoc?.googleCreditUnits)
      if (googleCredit !== null) snapshot.googleCreditCNY = googleCredit
    }
    const sessionBalance = sessionDoc?.user?.balance
    if (snapshot.balanceCNY === null && balanceDoc === undefined && typeof sessionBalance === 'number') {
      snapshot.balanceCNY = sessionBalance
      snapshot.balanceSource = 'cookie'
    }

    if (overviewDoc !== undefined) {
      const today = dailyStatsOf(overviewDoc, localDateKey(now()))
      if (today.cost !== null) snapshot.todayCostCNY = today.cost
      if (today.requests !== null) snapshot.todayRequests = today.requests
      const prefixes = apiKeyPrefixesOf(overviewDoc)
      if (prefixes.length > 0) snapshot.apiKeyPrefixes = prefixes
      // 今日统计行缺失时用 balance 的 todayCostUnits 兜底（同一口径的两份数据）。
      if (today.cost === null && balanceDoc !== undefined) {
        const fallback = cnyFromUnits(balanceDoc?.todayCostUnits)
        if (fallback !== null) snapshot.todayCostCNY = fallback
      }
    }

    if (settled.some(result => result.status === 'fulfilled')) snapshot.asOf = now()
    lastError = failures.length === 0 ? undefined : `账户接口读取失败：${failures.join('；')}`
  }

  return {
    /**
     * 读一次账户信息（受 60s 缓存约束）。
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<object>} 见模块文档的契约。
     */
    async read(options = {}) {
      const cookie = readCookie()
      const apiKey = readApiKey()
      if (cookie === undefined) {
        // cookie 没了，只有它才读得到的字段必须一起消失（否则「清除 cookie」之后
        // 卡片还显示旧的用户名/今日花费）。余额若来自 cookie 也一并清掉。
        resetCookieFields()
        if (snapshot.balanceSource === 'cookie') {
          snapshot.balanceCNY = null
          snapshot.balanceSource = null
          snapshot.asOf = 0
        }
      }
      if (apiKey === undefined && snapshot.balanceSource === 'key') {
        snapshot.balanceCNY = null
        snapshot.balanceSource = null
      }
      if (cookie === undefined && apiKey === undefined) {
        resetAll()
        return emptyDoc()
      }
      const fresh = attemptedAt !== 0 && now() - attemptedAt < ttlMs
      if (fresh && options.force !== true) return currentDoc()
      if (inFlight !== undefined) return inFlight
      attemptedAt = now()
      inFlight = fetchAll({ cookie, apiKey })
        .catch(error => {
          // fetchAll 自己吞了逐路失败；走到这里说明是编程/环境错误（如 AbortSignal 不可用）。
          lastError = `账户接口读取失败：${error instanceof Error ? error.message : String(error)}`
        })
        .finally(() => {
          inFlight = undefined
        })
        .then(() => currentDoc())
      return inFlight
    },

    /** 丢掉缓存（cookie / key 变更或清除后由路由调用）。 */
    invalidate() {
      attemptedAt = 0
      lastError = undefined
    },
  }
}