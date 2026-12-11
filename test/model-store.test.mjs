/**
 * 模型禁用清单的单测（不联网）。
 *
 * 覆盖：文件路径、读写/清除语义（空数组=全部启用）、过滤函数、坏文件降级。
 *
 * 运行：node --test --test-isolation=none test/model-store.test.mjs
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { filterListedModels, modelsFile, readDisabledModels, writeDisabledModels } from '../lib/model-store.mjs'

const ORIGINAL_HOME = process.env.DSH_HOME

after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
})

/** 临时 DSH home；用例结束删除目录并恢复环境变量。 */
function temporaryHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-models-'))
  process.env.DSH_HOME = dir
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
    if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_HOME
  })
  return dir
}

const MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
]

test('清单落在 $DSH_HOME/.penguin-models.json，默认是「全部启用」', (t) => {
  const dir = temporaryHome(t)
  assert.equal(modelsFile(), join(dir, '.penguin-models.json'))
  assert.deepEqual(readDisabledModels(), [])
})

test('写入/读取禁用清单，去重并丢掉非字符串', async (t) => {
  temporaryHome(t)
  const written = await writeDisabledModels(['deepseek-v4-pro', 'deepseek-v4-pro', '', 42])
  assert.deepEqual(written, ['deepseek-v4-pro'])
  assert.deepEqual(readDisabledModels(), ['deepseek-v4-pro'])
})

test('filterListedModels 只过滤清单里的 id，保持原顺序', () => {
  assert.deepEqual(filterListedModels(MODELS, []), MODELS)
  assert.deepEqual(filterListedModels(MODELS, ['deepseek-v4-pro']), [MODELS[0]])
  assert.deepEqual(filterListedModels(MODELS, ['not-in-catalog']), MODELS)
})

test('坏文件按「全部启用」处理', (t) => {
  temporaryHome(t)
  writeFileSync(modelsFile(), '{"version":1,"disabledModels":"nope"}')
  assert.deepEqual(readDisabledModels(), [])
})