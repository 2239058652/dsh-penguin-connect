/**
 * 网页会话 cookie 落盘与解析的单测（不联网）。
 *
 * 覆盖：两种粘贴形态的归一化、非法输入、JWT `exp` 解析、读写/清除、0600、
 * 坏文件降级。
 *
 * 运行：node --test --test-isolation=none test/session.test.mjs
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  clearSessionCookie,
  normalizeSessionCookie,
  parseSessionExpiry,
  readSessionCookie,
  readSessionStatus,
  sessionFile,
  writeSessionCookie,
} from '../lib/session.mjs'

const ORIGINAL_HOME = process.env.DSH_HOME

after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
})

/** 临时 DSH home；用例结束删除目录并恢复环境变量。 */
function temporaryHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-session-'))
  process.env.DSH_HOME = dir
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
  })
  return dir
}

/** 造一个 payload 带 `exp` 的 JWT（不验签，只测解码）。 */
function fakeJwt(expSeconds) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: '1', exp: expSeconds })}.signature`
}

test('归整：裸 JWT 补上 relay_session= 前缀', () => {
  const jwt = fakeJwt(1_800_000_000)
  assert.equal(normalizeSessionCookie(jwt), `relay_session=${jwt}`)
  assert.equal(normalizeSessionCookie(`  ${jwt}  `), `relay_session=${jwt}`)
})

test('归整：整条 relay_session=… 原样保留，带别的 cookie 时只取这一条', () => {
  const jwt = fakeJwt(1_800_000_000)
  assert.equal(normalizeSessionCookie(`relay_session=${jwt}`), `relay_session=${jwt}`)
  assert.equal(
    normalizeSessionCookie(`visitor=abc; relay_session=${jwt}; theme=dark`),
    `relay_session=${jwt}`,
  )
  // 带引号的粘贴（从某些 DevTools 面板复制会带）
  assert.equal(normalizeSessionCookie(`"relay_session=${jwt}"`), `relay_session=${jwt}`)
})

test('归整：空值与非法形状抛错', () => {
  assert.throws(() => normalizeSessionCookie(''), /不能为空/)
  assert.throws(() => normalizeSessionCookie('   '), /不能为空/)
  assert.throws(() => normalizeSessionCookie('not-a-jwt'), /形状不对/)
})

test('过期时间：从 JWT payload 的 exp 解析成毫秒', () => {
  const jwt = fakeJwt(1_800_000_000)
  assert.equal(parseSessionExpiry(jwt), 1_800_000_000_000)
  assert.equal(parseSessionExpiry(`relay_session=${jwt}`), 1_800_000_000_000)
  // 没有 exp / 不是 JWT：返回 null，界面显示「未知」。
  const noExp = `a.${Buffer.from('{"sub":"1"}').toString('base64url')}.c`
  assert.equal(parseSessionExpiry(noExp), null)
  assert.equal(parseSessionExpiry('garbage'), null)
})

test('保存后能读回 cookie 与状态，文件权限 0600', async (t) => {
  temporaryHome(t)
  const jwt = fakeJwt(1_800_000_000)
  const written = await writeSessionCookie(jwt)
  assert.equal(written.cookie, `relay_session=${jwt}`)
  assert.equal(written.expiresAt, 1_800_000_000_000)
  assert.equal(readSessionCookie(), `relay_session=${jwt}`)
  const status = readSessionStatus()
  assert.equal(status.configured, true)
  assert.equal(status.expiresAt, 1_800_000_000_000)
  assert.equal(typeof status.savedAt, 'number')
  // 磁盘上存的是完整 cookie 串，不是裸值。
  const disk = JSON.parse(readFileSync(sessionFile(), 'utf8'))
  assert.deepEqual(Object.keys(disk).sort(), ['cookie', 'expiresAt', 'savedAt', 'version'])
  assert.equal(disk.version, 1)
  assert.equal(disk.cookie, `relay_session=${jwt}`)
  if (process.platform !== 'win32') assert.equal(statSync(sessionFile()).mode & 0o777, 0o600)
})

test('清除后回到未配置状态，再清除一次也成功', async (t) => {
  temporaryHome(t)
  await writeSessionCookie(fakeJwt(1_800_000_000))
  await clearSessionCookie()
  assert.equal(readSessionCookie(), undefined)
  assert.deepEqual(readSessionStatus(), { configured: false, expiresAt: null, savedAt: null })
  await clearSessionCookie()
})

test('坏文件/版本不符按「未配置」处理', async (t) => {
  temporaryHome(t)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(sessionFile(), '{"version":1,"cookie":""}')
  assert.equal(readSessionStatus().configured, false)
  writeFileSync(sessionFile(), '{"version":9,"cookie":"relay_session=x.y.z"}')
  assert.equal(readSessionCookie(), undefined)
})