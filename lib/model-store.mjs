/**
 * 模型启用/禁用清单的落盘文件。
 *
 * 与 `dsh-raccoon-llm` / `dsh-marvis-connect` 的做法一致：**不放进 DSH 的 settings 文档**，
 * 因为那份文档的生命周期不由插件控制（`cordis.patch.yml` 被整体重写时，整条 entry
 * 连同禁用的模型一起消失，界面上就静默变成「全部启用」）。
 *
 * 语义：**空数组 = 全部启用**（黑名单）。
 *
 * 禁用只影响**模型选择器**（`listModels` 过滤），不拦截请求：已保存的会话仍能用
 * 被禁用的模型继续对话。
 *
 * @module dsh-penguin-connect/model-store
 */

import { join } from 'node:path'

import { dshHome } from './auth.mjs'
import { readJsonSync, writeJsonAtomic } from './json-file.mjs'

/** 磁盘上的形状；`version` 留作以后改结构时的门。 */
const STORE_VERSION = 1

/** 写盘队列：连点开关会并发 save，共用一条队列才不会被后写覆盖。 */
let writeChain = Promise.resolve()

/**
 * 模型清单文件路径：DSH home 下的 `.penguin-models.json`。
 * @returns {string}
 */
export function modelsFile() {
  return join(dshHome(), '.penguin-models.json')
}

/**
 * 去掉非字符串与空串，并按首次出现顺序去重。
 * @param {unknown} ids - 任意输入。
 * @returns {string[]}
 */
function sanitize(ids) {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.filter(id => typeof id === 'string' && id !== ''))]
}

/**
 * 读当前禁用清单（同步，给目录过滤用）。
 *
 * 读失败/文件不存在一律当作「全部启用」——读不出清单就把用户模型全禁掉危险得多。
 *
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {string[]}
 */
export function readDisabledModels(file = modelsFile()) {
  const doc = readJsonSync(file)
  if (doc === undefined || doc.version !== STORE_VERSION) return []
  return sanitize(doc.disabledModels)
}

/**
 * 按禁用清单过滤模型目录（纯函数，`listModels` 与状态路由共用）。
 *
 * @template {{ id: string }} T
 * @param {readonly T[]} models - 完整目录。
 * @param {readonly string[]} disabled - 禁用 id 列表。
 * @returns {T[]}
 */
export function filterListedModels(models, disabled) {
  if (disabled.length === 0) return [...models]
  const blocked = new Set(disabled)
  return models.filter(model => !blocked.has(model.id))
}

/**
 * 覆盖写禁用清单（0600，原子写）。
 *
 * 写盘串行：连点开关会并发 save，共用一条队列才不会被后写覆盖。
 *
 * @param {unknown} ids - 完整的禁用清单（不是增量）。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {Promise<string[]>} 实际落盘的清单。
 */
export function writeDisabledModels(ids, file = modelsFile()) {
  const next = sanitize(ids)
  const body = { version: STORE_VERSION, disabledModels: next }
  const run = writeChain.then(
    () => writeJsonAtomic(file, body),
    () => writeJsonAtomic(file, body),
  )
  // 队列本身不能因为某次失败就断掉，失败由调用方拿到。
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run.then(() => next)
}