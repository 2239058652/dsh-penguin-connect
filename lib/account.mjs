/**
 * 账户只读查询（用网页 cookie 调 `/api/session`、`/api/me/balance`、`/api/me/overview`）。
 *
 * 三条接口都只带 **Cookie**（HAR 里没有 Authorization），5–8s 超时，成功结果缓存 60s。
 * 失败时**不清空上一次成功的值**，只把原因写进 `error` —— 用户盯余额时，一次网络抖动
 * 不该把数字变成 `—`。
 *
 * 金额口径（来自实际抓包）：
 * - `accountUnits` / `todayCostUnits` / `googleCreditUnits` 是**字符串**，单位 `1e-12` CNY：
 *   `54960449536000` → ¥54.960449536；`googleCreditUnits` 即网页上的「Gemini 专用额度」。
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

/** 三条只读接口。 */
const ENDPOINTS = {
  session: '/api/session',
  balance: '/api/me/balance',
  overview: '/api/me/overview',
}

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
 * 带 cookie 发一条 GET 并解析 JSON。
 *
 * @param {object} input
 * @param {string} input.url
 * @param {string} input.cookie - 完整 cookie 串。
 * @param {typeof fetch} input.fetchImpl
 * @param {number} input.timeoutMs
 * @returns {Promise<unknown>}
 */
async function getJson({ url, cookie, fetchImpl, timeoutMs }) {
  const response = await fetchImpl(url, {
    headers: {
      accept: 'application/json',
      cookie,
      referer: `${ACCOUNT_ORIGIN}/`,
      'user-agent': PAGE_UA,
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`)
  }
  return response.json()
}

/**
 * 构造账户读取器。
 *
 * 一个插件实例一个：缓存与「上次成功值」都是实例状态。
 *
 * @param {object} [options]
 * @param {() => string | undefined} [options.readCookie] - 取当前 cookie（默认读会话文件）。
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
    googleCreditCNY: snapshot.googleCreditCNY,
    todayCostCNY: snapshot.todayCostCNY,
    todayRequests: snapshot.todayRequests,
    apiKeyPrefixes: [...snapshot.apiKeyPrefixes],
    asOf: snapshot.asOf,
    ...(lastError === undefined ? {} : { error: lastError }),
  })

  const fetchAll = async (cookie) => {
    const paths = [ENDPOINTS.session, ENDPOINTS.balance, ENDPOINTS.overview]
    const settled = await Promise.allSettled(
      paths.map(path => getJson({ url: `${origin}${path}`, cookie, fetchImpl, timeoutMs })),
    )
    const [sessionResult, balanceResult, overviewResult] = settled
    const failures = settled
      .map((result, index) => {
        if (result.status === 'fulfilled') return undefined
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason)
        return `${paths[index]}: ${reason}`
      })
      .filter(message => message !== undefined)

    const overviewDoc = overviewResult.status === 'fulfilled' ? overviewResult.value : undefined
    const sessionDoc = sessionResult.status === 'fulfilled' ? sessionResult.value : undefined
    const balanceDoc = balanceResult.status === 'fulfilled' ? balanceResult.value : undefined

    // 用户信息：overview 先填、session 覆盖（session 是账户页的权威来源）。
    if (overviewDoc !== undefined) {
      const fromOverview = userOf(overviewDoc)
      if (fromOverview !== null) snapshot.user = fromOverview
    }
    if (sessionDoc !== undefined) {
      const fromSession = userOf(sessionDoc)
      if (fromSession !== null) snapshot.user = fromSession
    }

    if (balanceDoc !== undefined) {
      const fromUnits = cnyFromUnits(balanceDoc?.accountUnits)
      if (fromUnits !== null) snapshot.balanceCNY = fromUnits
      // 网页上的「Gemini 专用额度」：Gemini 系模型优先从这个池子扣，与通用余额分开。
      const googleCredit = cnyFromUnits(balanceDoc?.googleCreditUnits)
      if (googleCredit !== null) snapshot.googleCreditCNY = googleCredit
    }
    // `/api/session` 的 user.balance 已是 CNY，是 balance 接口失败时的兜底。
    const sessionBalance = sessionDoc?.user?.balance
    if (snapshot.balanceCNY === null && balanceDoc === undefined && typeof sessionBalance === 'number') {
      snapshot.balanceCNY = sessionBalance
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

    const succeeded = settled.filter(result => result.status === 'fulfilled').length
    if (succeeded > 0) snapshot.asOf = now()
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
      if (cookie === undefined) {
        // 没 cookie 就没有账户信息可言：连上次成功值一起清掉，否则「清除 cookie」
        // 之后卡片还会一直显示旧余额。
        snapshot.user = null
        snapshot.balanceCNY = null
        snapshot.googleCreditCNY = null
        snapshot.todayCostCNY = null
        snapshot.todayRequests = null
        snapshot.apiKeyPrefixes = []
        snapshot.asOf = 0
        lastError = undefined
        attemptedAt = 0
        return emptyDoc()
      }
      const fresh = attemptedAt !== 0 && now() - attemptedAt < ttlMs
      if (fresh && options.force !== true) return currentDoc()
      if (inFlight !== undefined) return inFlight
      attemptedAt = now()
      inFlight = fetchAll(cookie)
        .catch(error => {
          // fetchAll 自己吞了三路失败；走到这里说明是编程/环境错误（如 AbortSignal 不可用）。
          lastError = `账户接口读取失败：${error instanceof Error ? error.message : String(error)}`
        })
        .finally(() => {
          inFlight = undefined
        })
        .then(() => currentDoc())
      return inFlight
    },

    /** 丢掉缓存（cookie 变更/清除后由路由调用）。 */
    invalidate() {
      attemptedAt = 0
      lastError = undefined
    },
  }
}