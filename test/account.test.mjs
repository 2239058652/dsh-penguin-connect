/**
 * 账户只读查询的单测（注入假 fetch，不联网）。
 *
 * 响应体形状取自实际抓包（HAR），金额口径是上游真实字段：
 * `accountUnits` 是字符串、单位 1e-12 CNY；`dailyStats[].cost` 已是 CNY。
 *
 * 覆盖：单位换算、今天统计行的取值、三路成功、部分失败保留旧值并给 error、
 * 60s 缓存与 force、无 cookie、缓存期间不重复打上游。
 *
 * 运行：node --test --test-isolation=none test/account.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  apiKeyPrefixesOf,
  cnyFromUnits,
  createAccountReader,
  dailyStatsOf,
  localDateKey,
  readBalanceByKey,
  userOf,
} from '../lib/account.mjs'

/** 上游今天统计行用的日期键：与本地时区对齐。 */
const NOW = Date.UTC(2026, 11, 11, 4, 0, 0)
const TODAY = localDateKey(NOW)

/** 一条响应：ok + JSON 体。 */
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

/** 一条失败响应。 */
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

const SESSION_BODY = {
  user: { id: 2555, username: '2239058652', role: 'user', membershipTier: 'standard', balance: 12.3456789 },
  avatarChangeEnabled: true,
  currency: { displayCurrency: 'CNY', cnyPerUsd: 7 },
  csrfToken: 'x',
}
const BALANCE_BODY = {
  userId: 2555,
  googleCreditUnits: '200000000000000',
  currency: 'CNY',
  accountUnits: '12345678900000',
  availableUnits: '12345678900000',
  todayCostUnits: '39550464000',
  asOf: '2026-12-11T08:57:03.393Z',
}
const OVERVIEW_BODY = {
  user: { id: 2555, username: '2239058652', membershipTier: 'standard', balance: 12.3456789 },
  apiKeys: [
    { id: 1889, name: 'dsh', keyPrefix: 'ep_testpref01', copyable: true },
    { id: 1900, name: 'other', keyPrefix: 'ep_OTHERKEY1', copyable: true },
  ],
  dailyStats: [
    { date: TODAY, requestCount: 10, successCount: 9, cost: 0.039550464 },
    { date: '2026-12-10', requestCount: 3, cost: 0.1 },
  ],
}

/**
 * 造一个按 URL 分派的假 fetch，并记录调用。
 * @param {Record<string, () => object>} table - 路径 → 响应工厂。
 */
function fakeFetch(table) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    const pathname = new URL(url).pathname
    const entry = table[pathname]
    if (entry === undefined) throw new Error(`unexpected fetch: ${url}`)
    return entry()
  }
  impl.calls = calls
  return impl
}

test('单位换算：accountUnits 字符串 → CNY，非法值返回 null', () => {
  assert.equal(cnyFromUnits('12345678900000'), 12.3456789)
  assert.equal(cnyFromUnits(39_550_464_000), 0.039550464)
  assert.equal(cnyFromUnits('abc'), null)
  assert.equal(cnyFromUnits(undefined), null)
})

test('解析：用户、今日统计行、上游 key 前缀', () => {
  assert.deepEqual(userOf(SESSION_BODY), { username: '2239058652', membershipTier: 'standard' })
  assert.equal(userOf({}), null)
  assert.deepEqual(dailyStatsOf(OVERVIEW_BODY, TODAY), { cost: 0.039550464, requests: 10 })
  assert.deepEqual(dailyStatsOf(OVERVIEW_BODY, '2020-01-01'), { cost: null, requests: null })
  assert.deepEqual(apiKeyPrefixesOf(OVERVIEW_BODY), ['ep_testpref01', 'ep_OTHERKEY1'])
  // 不是数组时给空结果而不是抛
  assert.deepEqual(dailyStatsOf({}, TODAY), { cost: null, requests: null })
  assert.deepEqual(apiKeyPrefixesOf({}), [])
})

test('无 cookie：configured=false，不打上游', async () => {
  const fetchImpl = fakeFetch({})
  const reader = createAccountReader({ readCookie: () => undefined, fetchImpl })
  const doc = await reader.read()
  assert.deepEqual(doc, {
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
  assert.equal(fetchImpl.calls.length, 0)
})

test('三路成功：余额/今日花费/今日请求/前缀/asOf 齐全，且只发 Cookie 头', async () => {
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => okJson(BALANCE_BODY),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({ readCookie: () => 'relay_session=abc', fetchImpl, now: () => NOW })
  const doc = await reader.read()
  assert.equal(doc.configured, true)
  assert.deepEqual(doc.user, { username: '2239058652', membershipTier: 'standard' })
  assert.equal(doc.balanceCNY, 12.3456789)
  // googleCreditUnits 与 accountUnits 同口径（1e-12 CNY）：网页上的「Gemini 专用额度」。
  assert.equal(doc.googleCreditCNY, 200)
  assert.equal(doc.todayCostCNY, 0.039550464)
  assert.equal(doc.todayRequests, 10)
  assert.deepEqual(doc.apiKeyPrefixes, ['ep_testpref01', 'ep_OTHERKEY1'])
  assert.equal(doc.asOf, NOW)
  assert.equal(doc.error, undefined)
  assert.equal(fetchImpl.calls.length, 3)
  for (const call of fetchImpl.calls) {
    assert.equal(call.init.headers.cookie, 'relay_session=abc')
    assert.equal(call.init.headers.authorization, undefined)
    assert.equal(call.init.headers.referer, 'https://go.penguin.ooo/')
  }
})

test('60s 缓存：缓存期内不重复打上游，force 会重打', async () => {
  let clock = NOW
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => okJson(BALANCE_BODY),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({ readCookie: () => 'relay_session=abc', fetchImpl, now: () => clock })
  await reader.read()
  assert.equal(fetchImpl.calls.length, 3)
  clock += 30_000
  await reader.read()
  assert.equal(fetchImpl.calls.length, 3)
  await reader.read({ force: true })
  assert.equal(fetchImpl.calls.length, 6)
  clock += 60_001
  await reader.read()
  assert.equal(fetchImpl.calls.length, 9)
})

test('部分失败：保留上次成功的字段，error 说明哪条失败', async () => {
  let balanceFails = false
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => (balanceFails ? failJson(401, 'expired') : okJson(BALANCE_BODY)),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({ readCookie: () => 'relay_session=abc', fetchImpl, now: () => NOW })
  const first = await reader.read()
  assert.equal(first.balanceCNY, 12.3456789)

  balanceFails = true
  const second = await reader.read({ force: true })
  // 余额保留上次成功的值
  assert.equal(second.balanceCNY, 12.3456789)
  assert.match(second.error, /\/api\/me\/balance: HTTP 401/)
  assert.equal(second.user.username, '2239058652')
  assert.equal(second.todayCostCNY, 0.039550464)
})

test('全部失败：字段保持 null/asOf=0，error 列出三条', async () => {
  const fetchImpl = fakeFetch({
    '/api/session': () => failJson(500),
    '/api/me/balance': () => failJson(500),
    '/api/me/overview': () => failJson(500),
  })
  const reader = createAccountReader({ readCookie: () => 'relay_session=abc', fetchImpl, now: () => NOW })
  const doc = await reader.read()
  assert.equal(doc.configured, true)
  assert.equal(doc.user, null)
  assert.equal(doc.balanceCNY, null)
  assert.equal(doc.asOf, 0)
  assert.match(doc.error, /\/api\/session: HTTP 500/)
  assert.match(doc.error, /\/api\/me\/balance: HTTP 500/)
  assert.match(doc.error, /\/api\/me\/overview: HTTP 500/)
})

test('清除 cookie 后 invalidate 会连上次成功值一起清掉', async () => {
  let cookie = 'relay_session=abc'
  const fetchImpl = fakeFetch({
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => okJson(BALANCE_BODY),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({ readCookie: () => cookie, fetchImpl, now: () => NOW })
  assert.equal((await reader.read()).balanceCNY, 12.3456789)
  cookie = undefined
  reader.invalidate()
  const cleared = await reader.read()
  assert.equal(cleared.configured, false)
  assert.equal(cleared.balanceCNY, null)
})

test('按 key 读余额：GET /api/me/by-key + Bearer，单位 1e-12 CNY', async () => {
  const fetchImpl = fakeFetch({
    '/api/me/by-key': () => okJson({ balance: { currency: 'CNY', units: '12345678900000' } }),
  })
  const read = await readBalanceByKey({ apiKey: 'ep_live_key', fetchImpl })
  assert.equal(read.balanceCNY, 12.3456789)
  assert.equal(read.currency, 'CNY')
  assert.equal(fetchImpl.calls[0].url, 'https://go.penguin.ooo/api/me/by-key')
  assert.equal(fetchImpl.calls[0].init.headers.authorization, 'Bearer ep_live_key')
  // 没有 balance.units 时是失败，不是 0
  const empty = fakeFetch({ '/api/me/by-key': () => okJson({}) })
  await assert.rejects(readBalanceByKey({ apiKey: 'k', fetchImpl: empty }), /balance\.units/)
})

test('只有 API key（没有 cookie）也能显示余额：balanceSource=key', async () => {
  const fetchImpl = fakeFetch({
    '/api/me/by-key': () => okJson({ balance: { currency: 'CNY', units: '12300000000000' } }),
  })
  const reader = createAccountReader({
    readCookie: () => undefined,
    readApiKey: () => 'ep_live_key',
    fetchImpl,
    now: () => NOW,
  })
  const doc = await reader.read()
  assert.equal(doc.configured, true)
  assert.equal(doc.balanceCNY, 12.3)
  assert.equal(doc.balanceSource, 'key')
  assert.equal(doc.user, null, '用户名只有 cookie 给得出')
  // 只打 by-key 一条，不打三条网页接口
  assert.deepEqual(fetchImpl.calls.map(call => new URL(call.url).pathname), ['/api/me/by-key'])
})

test('key 与 cookie 同时存在：余额以 by-key 为准，用户名/今日花费仍来自 cookie', async () => {
  const fetchImpl = fakeFetch({
    '/api/me/by-key': () => okJson({ balance: { currency: 'CNY', units: '1000000000000' } }),
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => okJson(BALANCE_BODY),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({
    readCookie: () => 'relay_session=abc',
    readApiKey: () => 'ep_live_key',
    fetchImpl,
    now: () => NOW,
  })
  const doc = await reader.read()
  assert.equal(doc.balanceCNY, 1, 'by-key 的 ¥1 覆盖 cookie 的 ¥54.96')
  assert.equal(doc.balanceSource, 'key')
  assert.equal(doc.user.username, '2239058652')
  assert.equal(doc.todayCostCNY, 0.039550464)
})

test('by-key 失败时退回 cookie 余额，并把失败原因写进 error', async () => {
  const fetchImpl = fakeFetch({
    '/api/me/by-key': () => failJson(401, 'bad key'),
    '/api/session': () => okJson(SESSION_BODY),
    '/api/me/balance': () => okJson(BALANCE_BODY),
    '/api/me/overview': () => okJson(OVERVIEW_BODY),
  })
  const reader = createAccountReader({
    readCookie: () => 'relay_session=abc',
    readApiKey: () => 'ep_live_key',
    fetchImpl,
    now: () => NOW,
  })
  const doc = await reader.read()
  assert.equal(doc.balanceCNY, 12.3456789)
  assert.equal(doc.balanceSource, 'cookie')
  assert.match(doc.error, /\/api\/me\/by-key: HTTP 401/)
})

test('清除 key 后，key 读出来的余额随之消失', async () => {
  let apiKey = 'ep_live_key'
  const fetchImpl = fakeFetch({
    '/api/me/by-key': () => okJson({ balance: { currency: 'CNY', units: '12300000000000' } }),
  })
  const reader = createAccountReader({
    readCookie: () => undefined,
    readApiKey: () => apiKey,
    fetchImpl,
    now: () => NOW,
  })
  assert.equal((await reader.read()).balanceCNY, 12.3)
  apiKey = undefined
  reader.invalidate()
  const doc = await reader.read()
  assert.equal(doc.configured, false)
  assert.equal(doc.balanceCNY, null)
  assert.equal(doc.balanceSource, null)
})