/**
 * 插件自有 key 文件与优先级解析的单测（不联网、不读真实的 ~/.dsh）。
 *
 * 覆盖：`$DSH_HOME/.penguin-auth.json` 读写/清除、0600、坏文件降级、
 * 优先级（插件文件 > 环境变量 > .credentials.yaml）、打码前缀。
 *
 * 运行：node --test --test-isolation=none test/plugin-auth.test.mjs
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  authFile,
  clearPluginApiKey,
  describeCredential,
  maskApiKey,
  readPluginApiKey,
  resolveApiKey,
  writePluginApiKey,
} from '../lib/auth.mjs'

const KEY = 'PENGUINGO_API_KEY'
const ORIGINAL_HOME = process.env.DSH_HOME
const ORIGINAL_KEY = process.env[KEY]

after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  if (ORIGINAL_KEY === undefined) delete process.env[KEY]
  else process.env[KEY] = ORIGINAL_KEY
})

/** 新建一个临时 DSH home；用例结束时删掉目录并恢复环境变量。 */
function temporaryHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-plugin-auth-'))
  process.env.DSH_HOME = dir
  delete process.env[KEY]
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
    if (ORIGINAL_KEY === undefined) delete process.env[KEY]
    else process.env[KEY] = ORIGINAL_KEY
  })
  return dir
}

test('key 文件落在 $DSH_HOME/.penguin-auth.json', (t) => {
  const dir = temporaryHome(t)
  assert.equal(authFile(), join(dir, '.penguin-auth.json'))
})

test('保存后能读回，且文件权限 0600', async (t) => {
  temporaryHome(t)
  const { savedAt } = await writePluginApiKey('  ep_live_abc123  ')
  assert.equal(typeof savedAt, 'number')
  assert.equal(readPluginApiKey(), 'ep_live_abc123')
  const mode = statSync(authFile()).mode & 0o777
  // Windows 上 chmod 近似空操作，只断言其余平台。
  if (process.platform !== 'win32') assert.equal(mode, 0o600)
})

test('清除后读不到，且再清除一次也成功（幂等）', async (t) => {
  temporaryHome(t)
  await writePluginApiKey('ep_live_abc123')
  await clearPluginApiKey()
  assert.equal(readPluginApiKey(), undefined)
  await clearPluginApiKey()
  assert.equal(readPluginApiKey(), undefined)
})

test('坏文件/版本不符按「未配置」处理', (t) => {
  const dir = temporaryHome(t)
  writeFileSync(authFile(), 'not json')
  assert.equal(readPluginApiKey(), undefined)
  writeFileSync(authFile(), JSON.stringify({ version: 99, apiKey: 'ep_x' }))
  assert.equal(readPluginApiKey(), undefined)
  writeFileSync(authFile(), JSON.stringify({ version: 1, apiKey: '   ' }))
  assert.equal(readPluginApiKey(), undefined)
  assert.equal(authFile(), join(dir, '.penguin-auth.json'))
})

test('优先级：插件文件 > 环境变量 > .credentials.yaml', async (t) => {
  const dir = temporaryHome(t)
  writeFileSync(join(dir, '.credentials.yaml'), `refs:\n  ${KEY}: "from-credentials"\n`)
  process.env[KEY] = 'from-env'
  assert.equal(resolveApiKey(), 'from-env')
  assert.equal(describeCredential().source, 'env')

  await writePluginApiKey('ep_from-file')
  assert.equal(resolveApiKey(), 'ep_from-file')
  assert.deepEqual(describeCredential(), {
    configured: true,
    source: 'plugin-file',
    maskedKey: 'ep_from…',
  })

  await clearPluginApiKey()
  assert.equal(resolveApiKey(), 'from-env')
  delete process.env[KEY]
  assert.equal(resolveApiKey(), 'from-credentials')
  assert.equal(describeCredential().source, 'credentials-file')
})

test('请求级 key 仍然最高优先', async (t) => {
  temporaryHome(t)
  await writePluginApiKey('ep_from-file')
  assert.equal(resolveApiKey({ apiKey: 'ep_request' }), 'ep_request')
})

test('未配置时 describeCredential 给出 none 与空 maskedKey', (t) => {
  temporaryHome(t)
  assert.deepEqual(describeCredential(), { configured: false, source: 'none', maskedKey: '' })
  assert.equal(resolveApiKey(), undefined)
})

test('打码前缀：前 7 位 + 省略号，短 key 不越界', (t) => {
  temporaryHome(t)
  assert.equal(maskApiKey('ep_testpref01abcdef'), 'ep_test…')
  assert.equal(maskApiKey('ep_'), 'ep_…')
  assert.equal(maskApiKey(''), '')
  assert.equal(maskApiKey(undefined), '')
})