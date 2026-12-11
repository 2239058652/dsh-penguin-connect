/**
 * 浏览器半身（client.js）的自检（不渲染、不联网）。
 *
 * 无构建步骤，所以这里改用「在 vm 里跑模块 + 假宿主」的方式验证：
 * - `window.__ModuleLoader__.load` 的 id 与 factory 形状；
 * - hub 取的两个具名导出 `PenguinCard` / `PENGUIN_ICON_DATA_URI`；
 * - 图标 data URI 与 icon.svg 同步（改图标忘了改字符串时这里会红）；
 * - `apply(fakeCtx)` 能注册设置卡片与输入框徽标两处，徽标的 `inject` 给出 `directoryFor`；
 * - 徽标只在当前 provider 是 `penguin` 时渲染，且渲染前不发请求（与 raccoon 一致）。
 *
 * 运行：node --test --test-isolation=none test/client-exports.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(HERE, '..')

/** 载入 client.js，返回模块加载器捕获的定义、factory 产出的 exports、effect 与请求记录。 */
function loadClient() {
  const code = readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8')
  let definition
  /** 假 React 收集的 effect 回调；由用例决定是否手动执行（真实 React 会在提交后执行）。 */
  const effects = []
  /** 浏览器侧发出的请求；用例断言「不该发请求」的分支。 */
  const fetches = []
  const sandbox = {
    window: { __ModuleLoader__: { load: value => { definition = value } } },
    console,
    fetch: async (...args) => {
      fetches.push(args)
      throw new Error('测试不联网')
    },
  }
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  assert.ok(definition !== undefined, 'client.js 必须调用 window.__ModuleLoader__.load')
  const react = {
    // 元素工厂只记录参数：既能断言「渲染了」，又不需要真 DOM。
    createElement: (...args) => ({ element: args }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => undefined],
    useEffect: callback => { effects.push(callback) },
    useCallback: callback => callback,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  }
  const exportsObject = definition.factory(specifier => {
    if (specifier === 'react') return react
    throw new Error(`unexpected require: ${specifier}`)
  })
  return { definition, exportsObject, effects, fetches }
}

/** 造一个只注册了两处 slot 的假宿主。 */
function fakeCtx(directories) {
  const registered = []
  const ctx = {
    get: name => (name === 'modelDirectories' ? directories : undefined),
    slots: {
      inject: (name, callback) => callback(),
      register: (options, component) => {
        registered.push({ options, component })
        return () => undefined
      },
    },
  }
  return { ctx, registered }
}

/** 取注册进来的输入框徽标。 */
function badgeOf(registered) {
  return registered.find(entry => entry.options.name === 'conversation.input.right')
}

test('模块 id 是包名，factory 返回带具名导出的 module.exports', () => {
  const { definition, exportsObject } = loadClient()
  assert.equal(definition.id, 'dsh-penguin-connect')
  assert.equal(typeof exportsObject.PenguinCard, 'function')
  assert.equal(typeof exportsObject.PenguinComposerBadge, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.equal(exportsObject.name, 'dsh-penguin-connect-client')
  // vm 里造出来的数组原型来自另一个 realm，转成当前 realm 的数组再比。
  assert.deepEqual([...exportsObject.inject], ['slots'])
  assert.equal(typeof exportsObject.PENGUIN_ICON_DATA_URI, 'string')
})

test('图标 data URI 与 icon.svg 一致', () => {
  const { exportsObject } = loadClient()
  const uri = exportsObject.PENGUIN_ICON_DATA_URI
  assert.match(uri, /^data:image\/svg\+xml,/)
  const decoded = decodeURIComponent(uri.slice('data:image/svg+xml,'.length))
  assert.match(decoded, /^<svg /)
  assert.match(decoded, /<\/svg>$/)
  const svg = readFileSync(join(PLUGIN_ROOT, 'icon.svg'), 'utf8')
  const normalize = text => text.replace(/\s+/g, ' ').trim()
  assert.equal(normalize(decoded), normalize(svg))
})

test('apply 在假宿主上注册设置卡片与输入框徽标，并给徽标注入 directoryFor', () => {
  const { exportsObject } = loadClient()
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'penguin', model: 'deepseek-flash' } }),
  }
  const { ctx, registered } = fakeCtx({
    directoryFor: sessionId => (sessionId === 's1' ? { store } : undefined),
  })
  exportsObject.apply(ctx)
  assert.equal(registered.length, 2)

  const card = registered.find(entry => entry.options.name === 'plugins.bundle.config')
  assert.equal(card.options.key, 'dsh-penguin-connect')
  // 卡片渲染函数本身不抛（用假 React 的元素工厂）。
  assert.doesNotThrow(() => card.component())

  const badge = badgeOf(registered)
  assert.equal(badge.options.id, 'dsh-penguin-connect:status')
  const injected = badge.options.inject()
  assert.equal(injected.directoryFor('s1'), store)
  assert.equal(injected.directoryFor('s2'), undefined)

  // 当前 provider 是 penguin：徽标渲染出来（不是 null）。
  const rendered = badge.component({ sessionId: 's1', directoryFor: injected.directoryFor })
  assert.notEqual(rendered, null)
})

test('penguin 会话：徽标懒加载 status 与 account 各一次', async () => {
  const { exportsObject, effects, fetches } = loadClient()
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'penguin', model: 'deepseek-flash' } }),
  }
  const { ctx, registered } = fakeCtx({ directoryFor: () => ({ store }) })
  exportsObject.apply(ctx)
  const injected = badgeOf(registered).options.inject()
  badgeOf(registered).component({ sessionId: 's1', directoryFor: injected.directoryFor })
  // 假 React 不执行 effect：手动跑一遍徽标的 effect。
  for (const effect of effects) effect()
  await new Promise(resolve => setTimeout(resolve, 10))
  // 两条 GET：status + account。
  assert.equal(fetches.length, 2)
})

test('没有 modelDirectories 服务时徽标不渲染，也不发请求', () => {
  const { exportsObject, effects, fetches } = loadClient()
  const { ctx, registered } = fakeCtx(undefined)
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()
  assert.equal(injected.directoryFor('s1'), undefined)

  assert.equal(badge.component({ sessionId: 's1', directoryFor: injected.directoryFor }), null)
  for (const effect of effects) effect()
  assert.equal(fetches.length, 0)
})

test('当前 provider 不是 penguin 时徽标不渲染，也不发请求', () => {
  const { exportsObject, effects, fetches } = loadClient()
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'codearts', model: 'x' } }),
  }
  const { ctx, registered } = fakeCtx({ directoryFor: () => ({ store }) })
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()

  assert.equal(badge.component({ sessionId: 's1', directoryFor: injected.directoryFor }), null)
  for (const effect of effects) effect()
  assert.equal(fetches.length, 0)
})