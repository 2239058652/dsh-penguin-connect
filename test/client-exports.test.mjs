/**
 * 浏览器半身（client.js）的自检（不渲染、不联网）。
 *
 * 无构建步骤，所以这里改用「在 vm 里跑模块 + 假宿主」的方式验证：
 * - `window.__ModuleLoader__.load` 的 id 与 factory 形状；
 * - hub 取的两个具名导出 `PenguinCard` / `PENGUIN_ICON_DATA_URI`；
 * - 图标 data URI 与 icon.svg 同步（改图标忘了改字符串时这里会红）；
 * - `apply(fakeCtx)` 能注册设置卡片与输入框图标两处，图标的 `inject` 给出 `directoryFor`；
 * - 输入框图标只在当前 provider 是 `penguin` 时渲染，且**弹窗打开前不发请求**；
 * - 打开弹窗后拉 status / account 各一次，并把读数渲染进弹窗。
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

/**
 * 载入 client.js，返回模块定义、exports，以及假 React 的渲染/副作用控制。
 *
 * 假 React 只为断言存在：`createElement` 记录参数，`useState` 用数组保存值
 * （让用例可以像用户点击那样改写状态再渲染一次），`useEffect` 收进队列由用例手动执行。
 */
function loadClient() {
  const code = readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8')
  let definition
  /** 待执行的 effect 回调（真实 React 会在提交后执行）。 */
  let effects = []
  /** 浏览器侧发出的请求；用例断言「不该发请求」的分支。 */
  const fetches = []
  /** 用例可替换的应答函数：返回 undefined 时按「测试不联网」抛错。 */
  let responder
  /** 跨渲染保留的 hook 状态；索引即调用顺序。 */
  const state = []
  let cursor = 0
  const sandbox = {
    window: { __ModuleLoader__: { load: value => { definition = value } } },
    console,
    // 弹窗打开时组件会在 document 上挂「点外面 / Esc」监听；这里只记录，不触达真实 DOM。
    document: { addEventListener: () => undefined, removeEventListener: () => undefined },
    fetch: async (path, ...rest) => {
      fetches.push([path, ...rest])
      const doc = responder?.(path)
      if (doc === undefined) throw new Error('测试不联网')
      return { ok: true, status: 200, json: async () => doc }
    },
  }
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  assert.ok(definition !== undefined, 'client.js 必须调用 window.__ModuleLoader__.load')
  const react = {
    createElement: (...args) => ({ element: args }),
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      const set = value => {
        state[index] = typeof value === 'function' ? value(state[index]) : value
      }
      return [state[index], set]
    },
    useEffect(callback) { effects.push(callback) },
    useCallback: callback => callback,
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    useRef: initial => ({ current: initial === undefined ? null : initial }),
  }
  const exportsObject = definition.factory(specifier => {
    if (specifier === 'react') return react
    throw new Error(`unexpected require: ${specifier}`)
  })
  /** 渲染一次组件：重置 hook 游标，返回元素树。 */
  const render = component => {
    cursor = 0
    return component()
  }
  /** 执行并清空这一轮渲染收集到的 effect。 */
  const runEffects = () => {
    const pending = effects
    effects = []
    for (const callback of pending) callback()
  }
  return { definition, exportsObject, fetches, state, render, runEffects, setResponder: fn => { responder = fn } }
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

/** 取注册进来的输入框图标。 */
function badgeOf(registered) {
  return registered.find(entry => entry.options.name === 'conversation.input.right')
}

/** 元素树里所有 props（含子元素），用来断言图标、弹窗与文案。 */
function nodesOf(tree) {
  const found = []
  const walk = node => {
    if (node === null || node === undefined || typeof node === 'string' || typeof node === 'number') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (typeof node !== 'object' || !Array.isArray(node.element)) return
    const [type, props, ...children] = node.element
    found.push({ type, props: props ?? {} })
    for (const child of children) walk(child)
  }
  walk(tree)
  return found
}

/** 元素树里所有字符串字面量。 */
function textOf(tree) {
  const parts = []
  const walk = node => {
    if (typeof node === 'string' || typeof node === 'number') {
      parts.push(String(node))
      return
    }
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (typeof node !== 'object' || !Array.isArray(node.element)) return
    for (const child of node.element.slice(2)) walk(child)
  }
  walk(tree)
  return parts.join(' ')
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
  // 图标文件末尾可能带换行（编辑器保存习惯不同），这里只要求以 </svg> 收尾。
  assert.match(decoded, /<\/svg>$|<\/svg>\s+$/)
  const svg = readFileSync(join(PLUGIN_ROOT, 'icon.svg'), 'utf8')
  const normalize = text => text.replace(/\s+/g, ' ').trim()
  assert.equal(normalize(decoded), normalize(svg))
})

test('apply 在假宿主上注册设置卡片与输入框图标，并给图标注入 directoryFor', () => {
  const { exportsObject, render } = loadClient()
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

  // 当前 provider 是 penguin：图标渲染出来（不是 null），且只有图标、没有弹窗。
  const rendered = render(() => badge.component({ sessionId: 's1', directoryFor: injected.directoryFor }))
  assert.notEqual(rendered, null)
  const nodes = nodesOf(rendered)
  assert.ok(nodes.some(node => node.type === 'img'), '关闭态应当只有图标按钮')
  assert.ok(!nodes.some(node => node.props.role === 'dialog'), '关闭态不该渲染弹窗')
  // 关闭态只有图标：没有任何文案（弹窗标题/读数都不在树里）。
  assert.equal(textOf(rendered), '', '关闭态不该有文案')
})

test('弹窗打开前不发请求，打开后拉 status 与 account 各一次', async () => {
  const { exportsObject, fetches, state, render, runEffects } = loadClient()
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'penguin', model: 'deepseek-flash' } }),
  }
  const { ctx, registered } = fakeCtx({ directoryFor: () => ({ store }) })
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()
  const draw = () => render(() => badge.component({ sessionId: 's1', directoryFor: injected.directoryFor }))

  // 关闭态：effect 跑完也不发请求（不轮询）。
  draw()
  runEffects()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(fetches.length, 0)

  // 把弹窗状态置为打开（useState 的调用顺序里第一个就是 open），再渲染。
  state[0] = true
  const opened = draw()
  runEffects()
  await new Promise(resolve => setTimeout(resolve, 10))

  // 两条 GET：status + account。
  assert.equal(fetches.length, 2)
  assert.deepEqual(fetches.map(call => call[0]).sort(), ['/api/penguin/account', '/api/penguin/status'])
  const nodes = nodesOf(opened)
  assert.ok(nodes.some(node => node.props.role === 'dialog'), '打开态要渲染弹窗')
  assert.match(textOf(opened), /Penguin Go/)
})

test('弹窗渲染读数：账户 / 余额 / 今日花费 / 模型 / key 掩码 / 登录态', async () => {
  const { exportsObject, state, render, runEffects, setResponder } = loadClient()
  const now = Date.now()
  setResponder(path => (path === '/api/penguin/status'
    ? {
      credential: { configured: true, maskedKey: 'ep_8tpa…' },
      session: { configured: true, expiresAt: now + 3_600_000, savedAt: now },
      models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    }
    : {
      configured: true,
      user: { username: '2239058652', membershipTier: 'standard' },
      balanceCNY: 54.940712536,
      googleCreditCNY: 199.22558335,
      todayCostCNY: 0.833704114,
      todayRequests: 40,
      asOf: now,
    }))
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'penguin', model: 'gemini-4-hydrogen' } }),
  }
  const { ctx, registered } = fakeCtx({ directoryFor: () => ({ store }) })
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()
  const draw = () => render(() => badge.component({ sessionId: 's1', directoryFor: injected.directoryFor }))

  state[0] = true
  draw()
  runEffects()
  await new Promise(resolve => setTimeout(resolve, 10))

  const text = textOf(draw())
  assert.match(text, /2239058652/)
  assert.match(text, /¥54\.94/)
  assert.match(text, /Gemini 专用额度/)
  assert.match(text, /¥199\.23/)
  assert.match(text, /0\.83/)
  assert.match(text, /\b40\b/)
  assert.match(text, /Gemini 4 Hydrogen/)
  assert.match(text, /ep_8tpa…/)
  assert.match(text, /剩余 59 分/)
})

test('没有 modelDirectories 服务时图标不渲染，也不发请求', () => {
  const { exportsObject, fetches, render, runEffects } = loadClient()
  const { ctx, registered } = fakeCtx(undefined)
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()
  assert.equal(injected.directoryFor('s1'), undefined)

  assert.equal(render(() => badge.component({ sessionId: 's1', directoryFor: injected.directoryFor })), null)
  runEffects()
  assert.equal(fetches.length, 0)
})

test('当前 provider 不是 penguin 时图标不渲染，也不发请求', () => {
  const { exportsObject, fetches, render, runEffects } = loadClient()
  const store = {
    subscribe: () => () => undefined,
    getSnapshot: () => ({ current: { provider: 'codearts', model: 'x' } }),
  }
  const { ctx, registered } = fakeCtx({ directoryFor: () => ({ store }) })
  exportsObject.apply(ctx)
  const badge = badgeOf(registered)
  const injected = badge.options.inject()

  assert.equal(render(() => badge.component({ sessionId: 's1', directoryFor: injected.directoryFor })), null)
  runEffects()
  assert.equal(fetches.length, 0)
})