/**
 * 凭证路径解析的单测（不联网、不读真实的 ~/.dsh）。
 *
 * 覆盖：`DSH_HOME` 定位、未设置时的回落路径、按 mtime 失效的缓存、
 * 以及不同凭证文件之间不会串用缓存。
 *
 * 运行：node --test --test-isolation=none test/auth.test.mjs
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { credentialsFile, dshHome, readCredentialRef } from '../lib/auth.mjs'

const KEY = 'PENGUINGO_API_KEY'
const ORIGINAL_HOME = process.env.DSH_HOME

after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
})

/** 新建一个临时 DSH home，测试结束时删掉目录。 */
function temporaryHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-auth-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  process.env.DSH_HOME = dir
  return dir
}

/** 把 refs 段写进凭证文件，并把 mtime 拨到给定秒。 */
function writeCredentials(dir, value, seconds) {
  const file = join(dir, '.credentials.yaml')
  writeFileSync(file, `refs:\n  ${KEY}: "${value}"\n`)
  if (seconds !== undefined) utimesSync(file, seconds, seconds)
  return file
}

test('DSH_HOME 指向的目录就是凭证目录', (t) => {
  const dir = temporaryHome(t)
  writeCredentials(dir, 'sk-from-dsh-home', 1_700_000_000)
  assert.equal(dshHome(), dir)
  assert.equal(credentialsFile(), join(dir, '.credentials.yaml'))
  assert.equal(readCredentialRef(KEY), 'sk-from-dsh-home')
})

test('未设置 DSH_HOME 时回落到 ~/.dsh（只比路径，不读真实文件）', () => {
  delete process.env.DSH_HOME
  assert.equal(dshHome(), join(homedir(), '.dsh'))
  assert.equal(credentialsFile(), join(homedir(), '.dsh', '.credentials.yaml'))
})

test('缓存按 mtime 失效：同路径内容变化后读到新值', (t) => {
  const dir = temporaryHome(t)
  writeCredentials(dir, 'first', 1_700_000_000)
  assert.equal(readCredentialRef(KEY), 'first')
  writeCredentials(dir, 'second', 1_700_000_100)
  assert.equal(readCredentialRef(KEY), 'second')
})

test('缓存不跨文件：两个凭据文件 mtime 相同时各读各的', (t) => {
  const first = temporaryHome(t)
  writeCredentials(first, 'from-first', 1_700_000_000)
  assert.equal(readCredentialRef(KEY), 'from-first')
  const second = temporaryHome(t)
  writeCredentials(second, 'from-second', 1_700_000_000)
  assert.equal(readCredentialRef(KEY), 'from-second')
  process.env.DSH_HOME = first
  assert.equal(readCredentialRef(KEY), 'from-first')
})