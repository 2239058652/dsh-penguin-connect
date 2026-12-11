/**
 * 宿主级验证：用真实的 `PiAiAdapter`（来自 DSH 安装目录）驱动本插件的 adapter，
 * 发一条真实 MMSP 请求并打印 Harness StreamChunk 序列。
 *
 * 不安装任何依赖：
 * - `@earendil-works/pi-ai` 已复制到本目录 node_modules；
 * - `@deepseek-ai/*` 走 module resolve hook：先让 Node 正常解析（插件包内部
 *   自己的依赖照旧），解析不到时才兜底指到 DSH 安装目录里的真实包。
 *
 * 会产生极少量额度消耗，只在手动运行时使用：
 *   node test/adapter-smoke.mjs
 */

import { registerHooks } from 'node:module'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const LINKS = 'C:\\Users\\22390\\AppData\\Local\\pnpm\\store\\v11\\links\\@deepseek-ai'

/** 在 links 目录下递归找名为 name 的包（深度受限）。 */
function findPackageDir(root, name, depth = 0) {
  if (depth > 5) return undefined
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, 'utf8')).name === name) return dir
      } catch {
        // 坏 package.json 跳过
      }
    }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const found = findPackageDir(join(root, entry.name), name, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** 包目录 → 入口文件 URL（读 exports['.'] 或 main）。 */
function entryUrl(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const exported = pkg.exports?.['.']
  const entry = typeof exported === 'string'
    ? exported
    : exported?.default ?? exported?.import ?? pkg.main ?? 'index.js'
  return pathToFileURL(join(dir, entry)).href
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('@deepseek-ai/')) throw error
      const short = specifier.slice('@deepseek-ai/'.length)
      if (!existsSync(join(LINKS, short))) throw error
      const dir = findPackageDir(join(LINKS, short), specifier)
      if (dir === undefined) throw error
      return { url: entryUrl(dir), shortCircuit: true }
    }
  },
})

const { DEFAULT_BASE_URL } = await import('../lib/models.mjs')
const { resolveApiKey } = await import('../lib/auth.mjs')
const { createPenguinAdapter } = await import('../lib/adapter.mjs')

const key = resolveApiKey()
if (key === undefined) {
  console.error('缺少 PENGUINGO_API_KEY')
  process.exit(2)
}

const penguin = createPenguinAdapter({
  resolveApiKey: async () => key,
  baseUrl: () => DEFAULT_BASE_URL,
})
// 真实目录：先拉远端（免费的 GET /models），再看 listModels 是否列出动态模型。
const snapshot = await penguin.catalog.refresh({ force: true })
penguin.invalidate()
console.log('catalog:', snapshot.source, snapshot.entries.length, snapshot.error ?? '')
const { adapter } = penguin

console.log('listModels:', JSON.stringify(await adapter.listModels('penguin')))
console.log('providerInfo:', JSON.stringify(adapter.providerInfo('penguin')))
console.log('resolveModel:', JSON.stringify(await adapter.resolveModel('penguin', 'deepseek-flash')))

const controller = new AbortController()
const timer = setTimeout(() => controller.abort(new Error('smoke timeout')), 60_000)
const events = []
for await (const chunk of adapter.stream({
  provider: 'penguin',
  model: 'deepseek-flash',
  messages: [{
    role: 'user',
    content: [{ type: 'text', text: '用 get_weather 工具查一下深圳天气，只调用工具即可' }],
    timestamp: Date.now(),
  }],
  tools: [{
    name: 'get_weather',
    description: 'Get weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  }],
  maxTokens: 512,
  reasoningEffort: 'low',
  signal: controller.signal,
})) {
  events.push(chunk)
  console.log('CHUNK', JSON.stringify(chunk).slice(0, 300))
}
clearTimeout(timer)
console.log('---')
console.log('chunk types:', events.map(chunk => chunk.type).join(','))
console.log('total chunks:', events.length)
