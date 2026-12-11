/**
 * 网页会话 cookie（`relay_session`）的落盘与解析。
 *
 * 网页端的账户信息（用户名、会员档、余额、今日花费）只能带 Cookie 调，
 * 没有对应的 API key 接口。所以卡片允许用户把浏览器里的 `relay_session`
 * 粘进来，存到 `$DSH_HOME/.penguin-session.json`（0600）。
 *
 * **这个 cookie 只用于只读账户查询**，不参与 MMSP 对话 —— 对话仍然走 API key。
 * 因此文件坏掉/过期只影响卡片上的账户信息，不影响模型能不能用。
 *
 * @module dsh-penguin-connect/session
 */

import { join } from 'node:path'

import { dshHome } from './auth.mjs'
import { readJsonSync, removeJsonFile, writeJsonAtomic } from './json-file.mjs'

/** 会话文件的版本号；结构变更时用来拒绝旧文件。 */
const SESSION_VERSION = 1

/** 网页登录态用的 cookie 名。 */
export const SESSION_COOKIE_NAME = 'relay_session'

/**
 * 会话文件路径：DSH home 下的 `.penguin-session.json`。
 * @returns {string}
 */
export function sessionFile() {
  return join(dshHome(), '.penguin-session.json')
}

/**
 * 从一条完整 cookie / 裸 JWT 里取出 `relay_session` 的值。
 *
 * @param {string} raw - `relay_session=eyJ…` 或裸 `eyJ…`（也接受带其它 cookie 的整条头）。
 * @returns {string | undefined}
 */
function cookieValueOf(raw) {
  const named = /(?:^|;\s*)relay_session=([^;]+)/.exec(raw)
  if (named !== null) {
    const value = named[1].trim()
    return value === '' ? undefined : value
  }
  return undefined
}

/**
 * 把用户粘贴的内容规整成完整 cookie 串（`relay_session=<jwt>`）。
 *
 * 接受两种输入：浏览器里复制的`relay_session=eyJ…`（可能还带别的 cookie），
 * 或者只粘 JWT 的 `eyJ…` 值。统一存成带名字的完整串，调上游时直接当 Cookie 头用。
 *
 * @param {string} raw - 用户粘贴的内容。
 * @returns {string} 形如 `relay_session=eyJ…`。
 * @throws 内容为空或形状不像 JWT 时。
 */
export function normalizeSessionCookie(raw) {
  const text = typeof raw === 'string' ? raw.trim().replace(/^['"]|['"]$/g, '') : ''
  if (text === '') throw new Error('cookie 不能为空')
  const named = cookieValueOf(text)
  if (named !== undefined) return `${SESSION_COOKIE_NAME}=${named}`
  // 裸 JWT：三段 base64url，用 . 分隔。网页端的 JWT header 恒以 `eyJ` 开头。
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(text)) {
    return `${SESSION_COOKIE_NAME}=${text}`
  }
  throw new Error('cookie 形状不对：粘贴 relay_session 的 JWT 值，或整条 relay_session=…')
}

/**
 * 从 cookie 里的 JWT 读过期时间。
 *
 * 只解码 payload（不验签、不请求），取不到 `exp` 时返回 `null` —— 过期时间只用于
 * 界面提示，宁可显示「未知」也不要因此拒绝用户已能用的 cookie。
 *
 * @param {string} cookie - 完整 cookie 串或裸 JWT。
 * @returns {number | null} epoch ms。
 */
export function parseSessionExpiry(cookie) {
  const text = typeof cookie === 'string' ? cookie : ''
  const value = cookieValueOf(text) ?? text.trim()
  const parts = value.split('.')
  if (parts.length < 2) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    const exp = payload?.exp
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null
  } catch {
    return null
  }
}

/**
 * 读当前会话状态（不泄露 cookie 值）。
 *
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {{ configured: boolean, expiresAt: number | null, savedAt: number | null }}
 */
export function readSessionStatus(file = sessionFile()) {
  const doc = readJsonSync(file)
  if (doc === undefined || doc.version !== SESSION_VERSION) {
    return { configured: false, expiresAt: null, savedAt: null }
  }
  if (typeof doc.cookie !== 'string' || doc.cookie.trim() === '') {
    return { configured: false, expiresAt: null, savedAt: null }
  }
  return {
    configured: true,
    expiresAt: typeof doc.expiresAt === 'number' && Number.isFinite(doc.expiresAt) ? doc.expiresAt : null,
    savedAt: typeof doc.savedAt === 'number' && Number.isFinite(doc.savedAt) ? doc.savedAt : null,
  }
}

/**
 * 读 cookie 值本身（只给服务端调上游用，不要下发给浏览器）。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {string | undefined}
 */
export function readSessionCookie(file = sessionFile()) {
  const doc = readJsonSync(file)
  if (doc === undefined || doc.version !== SESSION_VERSION) return undefined
  if (typeof doc.cookie !== 'string') return undefined
  const cookie = doc.cookie.trim()
  return cookie === '' ? undefined : cookie
}

/**
 * 保存一条会话 cookie（0600，原子写）。
 *
 * 调用方负责先验证 cookie 可用（`GET /api/session` 通得过）；这里只落盘。
 *
 * @param {string} raw - 用户粘贴的内容，见 {@link normalizeSessionCookie}。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {Promise<{ cookie: string, expiresAt: number | null, savedAt: number }>}
 */
export async function writeSessionCookie(raw, file = sessionFile()) {
  const cookie = normalizeSessionCookie(raw)
  const savedAt = Date.now()
  const expiresAt = parseSessionExpiry(cookie)
  await writeJsonAtomic(file, { version: SESSION_VERSION, cookie, savedAt, expiresAt })
  return { cookie, expiresAt, savedAt }
}

/**
 * 清掉会话文件；文件不存在也算成功。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {Promise<void>}
 */
export async function clearSessionCookie(file = sessionFile()) {
  await removeJsonFile(file)
}