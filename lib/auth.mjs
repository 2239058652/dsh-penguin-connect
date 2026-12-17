/**
 * Penguin Go 凭证解析。
 *
 * 优先级：
 * 1. 请求级 apiKey（PiAiAdapter 的 resolveApiKey 返回值，或 profile 的 apiKeyEnv 解析结果）
 * 2. 插件自有文件 `$DSH_HOME/.penguin-auth.json`（卡片里粘贴保存的 key）
 * 3. 环境变量 `PENGUINGO_API_KEY`
 * 4. DSH home 下 `.credentials.yaml` 的 refs 段（轻量解析，不引 yaml 依赖）
 *
 * ②是新增的主路：卡片写文件，不写 `cordis.patch.yml` —— 那份配置会被整体重写，
 * 且 key 出现在配置文档里就等于泄漏。③④保留旧路做迁移回退，不删用户的 credentials 行。
 *
 * DSH home 与兄弟插件同一约定：取 `DSH_HOME`，未设置时回落 `~/.dsh`。
 * 只用本地文件与环境变量，不发任何校验请求。
 *
 * @module dsh-penguin-connect/auth
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readJsonSync, removeJsonFile, writeJsonAtomic } from './json-file.mjs'

/** 插件自有 key 文件的版本号；结构变更时用来拒绝旧文件。 */
const AUTH_VERSION = 1

/** 缓存凭证文件内容，按（路径, mtime）失效。 */
const cache = { file: '', mtimeMs: -1, value: undefined }

/**
 * DSH home：环境变量 `DSH_HOME` 优先，未设置时是用户目录下的 `.dsh`。
 * @returns {string}
 */
export function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** 凭证文件路径：DSH home 下的 `.credentials.yaml`。 */
export function credentialsFile() {
  return join(dshHome(), '.credentials.yaml')
}

/**
 * 插件自有 API key 文件路径。
 *
 * 放在 DSH home 而不是插件目录：插件被升级/重装时目录可能被覆盖，凭证不能跟着丢。
 * 也不写 `cordis.patch.yml`：那份文档会被宿主整体重写，且 key 明文进配置等于泄漏。
 *
 * @returns {string}
 */
export function authFile() {
  return join(dshHome(), '.penguin-auth.json')
}

/**
 * 从 credentials 文件里取一个 ref 的字面值。
 *
 * `refs:` 段是扁平的 `KEY: value` 映射；只做行级解析，够用且零依赖。
 * 解析失败或文件不存在返回 undefined。
 *
 * @param {string} name - 引用名，如 `PENGUINGO_API_KEY`
 * @returns {string | undefined}
 */
export function readCredentialRef(name, file = credentialsFile()) {
  let stat
  try {
    stat = statSync(file)
  } catch {
    return undefined
  }
  if (cache.file !== file || stat.mtimeMs !== cache.mtimeMs || cache.value === undefined) {
    try {
      cache.value = readFileSync(file, 'utf8')
      cache.file = file
      cache.mtimeMs = stat.mtimeMs
    } catch {
      return undefined
    }
  }
  const pattern = new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s#]+))\\s*(?:#.*)?$`, 'm')
  const match = pattern.exec(cache.value)
  if (match === null) return undefined
  const value = (match[1] ?? match[2] ?? match[3] ?? '').trim()
  return value === '' ? undefined : value
}

/**
 * 读插件自有 key 文件里的 apiKey。
 *
 * 文件坏掉、版本号不认识、`apiKey` 不是非空字符串，一律当作「没配置」：
 * 把坏文件当成有效凭证会让每次请求都拿一个空 key 去撞上游 401。
 *
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {string | undefined}
 */
export function readPluginApiKey(file = authFile()) {
  const doc = readJsonSync(file)
  if (doc === undefined) return undefined
  if (doc.version !== AUTH_VERSION) return undefined
  if (typeof doc.apiKey !== 'string') return undefined
  const key = doc.apiKey.trim()
  return key === '' ? undefined : key
}

/**
 * 写入插件自有 key 文件（0600，原子写）。
 *
 * 调用方负责先验证 key 可用；这里只落盘，不发请求。
 *
 * @param {string} apiKey - 用户粘贴的 key。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {Promise<{ savedAt: number }>}
 */
export async function writePluginApiKey(apiKey, file = authFile()) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key === '') throw new Error('API key 不能为空')
  const savedAt = Date.now()
  await writeJsonAtomic(file, { version: AUTH_VERSION, apiKey: key, savedAt })
  return { savedAt }
}

/**
 * 清掉插件自有 key 文件；文件不存在也算成功。
 * @param {string} [file] - 覆盖路径（测试用）。
 * @returns {Promise<void>}
 */
export async function clearPluginApiKey(file = authFile()) {
  await removeJsonFile(file)
}

/**
 * 把 key 打码成「前缀 + 省略号」，给界面用。
 *
 * 前 7 位足够用户认出是哪把 key（Penguin 的 key 以 `ep_` 开头，`ep_test…`），
 * 又不至于暴露可用凭证。空值返回空串，让调用方能直接渲染。
 *
 * @param {string | undefined} apiKey - 原始 key。
 * @returns {string}
 */
export function maskApiKey(apiKey) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key === '') return ''
  return `${key.slice(0, 7)}…`
}

/**
 * 解析可用的 API key。
 *
 * @param {object} [input]
 * @param {string} [input.apiKey] - 请求级 key（最高优先级）
 * @param {string} [input.apiKeyEnv] - 引用名/环境变量名，默认 `PENGUINGO_API_KEY`
 * @returns {string | undefined}
 */
export function resolveApiKey({ apiKey, apiKeyEnv = 'PENGUINGO_API_KEY' } = {}) {
  if (typeof apiKey === 'string' && apiKey.trim() !== '') return apiKey.trim()
  const fromPlugin = readPluginApiKey()
  if (fromPlugin !== undefined) return fromPlugin
  const fromEnv = process.env[apiKeyEnv]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return readCredentialRef(apiKeyEnv)
}

/**
 * 判断当前是否配置了凭证（只读，不泄露值）。
 *
 * @param {object} [input]
 * @param {string} [input.apiKeyEnv] - 引用名/环境变量名。
 * @returns {{ configured: boolean, source: 'plugin-file' | 'env' | 'credentials-file' | 'none', maskedKey: string }}
 */
export function describeCredential({ apiKeyEnv = 'PENGUINGO_API_KEY' } = {}) {
  const fromPlugin = readPluginApiKey()
  if (fromPlugin !== undefined) {
    return { configured: true, source: 'plugin-file', maskedKey: maskApiKey(fromPlugin) }
  }
  const fromEnv = process.env[apiKeyEnv]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return { configured: true, source: 'env', maskedKey: maskApiKey(fromEnv) }
  }
  const ref = readCredentialRef(apiKeyEnv)
  if (ref !== undefined) {
    return { configured: true, source: 'credentials-file', maskedKey: maskApiKey(ref) }
  }
  return { configured: false, source: 'none', maskedKey: '' }
}