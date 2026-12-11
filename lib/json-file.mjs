/**
 * 插件自有状态文件的读写工具。
 *
 * 三个落盘文件（`.penguin-auth.json` / `.penguin-session.json` / `.penguin-models.json`）
 * 同一套规矩：JSON、原子写、`0600`。抽出来是因为三处的写法完全一致，各自复制一份
 * 只会在「Windows 上 chmod 失败要不要抛」这类细节上漂移。
 *
 * 不做内存缓存：文件都在 1KB 以内，一次同步读的代价远小于缓存失效写错的代价
 * （凭证缓存串号会让卡片显示别人的 key 状态）。
 *
 * @module dsh-penguin-connect/json-file
 */

import { readFileSync } from 'node:fs'
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * 同步读一个 JSON 对象文件。
 *
 * 文件不存在、不是 JSON、或顶层不是对象时一律返回 `undefined` —— 调用方
 * 只关心「有没有可用状态」，坏文件按「没配置」处理比抛错更安全。
 *
 * @param {string} file - 绝对路径。
 * @returns {Record<string, unknown> | undefined}
 */
export function readJsonSync(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

/**
 * 原子写一个 JSON 对象文件（默认 0600）。
 *
 * 先写同目录的唯一临时名再 rename：写到一半被打断时，旧文件仍然完整。
 * 临时名必须唯一 —— 连点按钮会并发落盘，共用一个 tmp 时先完成的 rename
 * 会把 tmp 挪走，后一个 chmod 就 ENOENT。
 *
 * @param {string} file - 绝对路径。
 * @param {unknown} value - 要序列化的值。
 * @param {number} [mode] - 文件权限，默认 `0o600`。
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(file, value, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true })
  const body = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(tmp, body, { mode })
    // Windows 上 chmod 近乎空操作，失败不能把整个流程掀翻。
    await chmod(tmp, mode).catch(() => {})
    await rename(tmp, file)
  } catch {
    await unlink(tmp).catch(() => {})
    await writeFile(file, body, { mode })
  }
}

/**
 * 删掉一个状态文件；文件本来就不存在时静默成功。
 * @param {string} file - 绝对路径。
 * @returns {Promise<void>}
 */
export async function removeJsonFile(file) {
  try {
    await unlink(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}