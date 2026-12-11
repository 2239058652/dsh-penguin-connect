/**
 * Penguin Go 凭证解析。
 *
 * 优先级：
 * 1. 请求级 apiKey（PiAiAdapter 的 resolveApiKey 返回值，或 profile 的 apiKeyEnv 解析结果）
 * 2. 环境变量 `PENGUINGO_API_KEY`
 * 3. DSH home 下 `.credentials.yaml` 的 refs 段（轻量解析，不引 yaml 依赖）
 *
 * DSH home 与兄弟插件同一约定：取 `DSH_HOME`，未设置时回落 `~/.dsh`。
 * 只用本地文件与环境变量，不发任何校验请求。
 *
 * @module dsh-penguin-connect/auth
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
 * 解析可用的 API key。
 *
 * @param {object} [input]
 * @param {string} [input.apiKey] - 请求级 key（最高优先级）
 * @param {string} [input.apiKeyEnv] - 引用名/环境变量名，默认 `PENGUINGO_API_KEY`
 * @returns {string | undefined}
 */
export function resolveApiKey({ apiKey, apiKeyEnv = 'PENGUINGO_API_KEY' } = {}) {
  if (typeof apiKey === 'string' && apiKey.trim() !== '') return apiKey.trim()
  const fromEnv = process.env[apiKeyEnv]
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return readCredentialRef(apiKeyEnv)
}

/**
 * 判断当前是否配置了凭证（只读，不泄露值）。
 * @param {object} [input]
 * @returns {{ configured: boolean, source: 'request' | 'env' | 'credentials-file' | 'none' }}
 */
export function describeCredential({ apiKeyEnv = 'PENGUINGO_API_KEY' } = {}) {
  if (process.env[apiKeyEnv]?.trim()) return { configured: true, source: 'env' }
  if (readCredentialRef(apiKeyEnv) !== undefined) return { configured: true, source: 'credentials-file' }
  return { configured: false, source: 'none' }
}
