/**
 * 浏览器半身：设置卡片 + 输入框图标（点开弹窗）。
 *
 * 数据一律走宿主同源路由（lib/web.mjs），浏览器侧不接触 API key / cookie 的值：
 * - GET  /api/penguin/status           凭证/登录态、模型清单与开关状态
 * - POST /api/penguin/key              {apiKey} 保存 / {clear:true} 清除
 * - POST /api/penguin/session          {cookie} 保存 / {clear:true} 清除
 * - GET  /api/penguin/account          账户（用户名/会员/余额/今日花费，60s 缓存）
 * - GET/POST /api/penguin/enabled-models 模型勾选（形状同 dsh-codearts-connect）
 * - POST /api/penguin/models           强制刷新对话模型目录（只读，跳过 5 分钟缓存）
 * - POST /api/penguin/test             发一条最小 MMSP 请求验证连通性（会消耗极少量额度）
 *
 * `require('dsh-penguin-connect/client')` 会在 factory 里拿到本模块的 exports：
 * `PenguinCard`（页面组件）与 `PENGUIN_ICON_DATA_URI`（icon.svg 的 data URI）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-penguin-connect',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement

    /**
     * 插件图标的 data URI（`icon.svg` 的百分号编码）。
     *
     * 无构建步骤，所以没有「读文件转 URI」的环节：字符串直接内联在这里。
     * hub 的 tab 栏按 `<img src>` 渲染它，不额外发请求。
     */
    const PENGUIN_ICON_DATA_URI = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20xmlns%3Axlink%3D%22http%3A%2F%2Fwww.w3.org%2F1999%2Fxlink%22%20viewBox%3D%22139%20129%20954%20954%22%3E%3Cdefs%3E%3CclipPath%20id%3D%22rounded%22%3E%3Crect%20x%3D%22139%22%20y%3D%22129%22%20width%3D%22954%22%20height%3D%22954%22%20rx%3D%22230%22%2F%3E%3C%2FclipPath%3E%3ClinearGradient%20id%3D%22a%22%20x1%3D%22432%22%20x2%3D%22978%22%20y1%3D%22304%22%20y2%3D%22884%22%20gradientUnits%3D%22userSpaceOnUse%22%3E%3Cstop%20stop-color%3D%22%23111b2a%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23091423%22%2F%3E%3C%2FlinearGradient%3E%3ClinearGradient%20id%3D%22b%22%3E%3Cstop%20stop-color%3D%22%230e1928%22%2F%3E%3Cstop%20offset%3D%22.4%22%20stop-color%3D%22%230b2963%22%2F%3E%3Cstop%20offset%3D%22.7%22%20stop-color%3D%22%23054ac8%22%2F%3E%3Cstop%20offset%3D%22.82%22%20stop-color%3D%22%230258f4%22%2F%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23015dfc%22%2F%3E%3C%2FlinearGradient%3E%3ClinearGradient%20xlink%3Ahref%3D%22%23b%22%20id%3D%22c%22%20x1%3D%22964%22%20x2%3D%221065%22%20y1%3D%22451%22%20y2%3D%22423%22%20gradientUnits%3D%22userSpaceOnUse%22%2F%3E%3ClinearGradient%20xlink%3Ahref%3D%22%23b%22%20id%3D%22d%22%20x1%3D%22365%22%20x2%3D%22260%22%20y1%3D%22800%22%20y2%3D%22860%22%20gradientUnits%3D%22userSpaceOnUse%22%2F%3E%3ClinearGradient%20xlink%3Ahref%3D%22%23b%22%20id%3D%22e%22%20x1%3D%22442%22%20x2%3D%22350%22%20y1%3D%22836%22%20y2%3D%22905%22%20gradientUnits%3D%22userSpaceOnUse%22%2F%3E%3C%2Fdefs%3E%3Cg%20clip-path%3D%22url(%23rounded)%22%3E%3Cpath%20fill%3D%22%23fefefe%22%20d%3D%22M0%200h1254v1254H0Z%22%2F%3E%3Cpath%20fill%3D%22%23015dfc%22%20d%3D%22M475%20558v3c-1%200-3%201-4%201-16%204-31%209-47%2014-1%200-2%201-4%201-76%2026-179%2067-217%20143-7%2015-9%2029-4%2045%202%205%204%2010%208%2014s4%204%204%206c1%201%203%201%204%202s2%201%203%202c9%206%2018%2010%2029%2014%204%201%204%201%208%203v2c-23%204-48-1-67-14-12-9-19-19-22-34-2-28%208-50%2027-71%201-2%203-4%205-6s4-4%205-6l3-3h2c1-1%201-3%202-4%2020-19%2044-35%2069-48%201-1%203-2%204-2%2014-8%2029-15%2044-21l9-3c36-15%2074-26%20112-34%201%200%202%200%203-1%2017-3%2017-3%2024-3m571%20110c-7%2013-22%2025-33%2035l-3%203c-7%206-15%2012-23%2018-1%201-2%202-3%202-71%2054-153%2093-236%20122-1%200-2%201-3%201-31%2011-63%2020-95%2027-1%200-1%200-4%201-65%2014-132%2017-198%208%200-1-1-1-1-2%204-1%207-2%2011-2%20141-16%20278-54%20423-118%201%200%202-1%203-1%2026-12%2051-24%2075-38%201%200%201%200%205-3%2014-8%2027-16%2040-24%201-1%202-1%204-2%2011-8%2021-16%2032-24%204-3%204-3%206-3%22%2F%3E%3Cpath%20fill%3D%22url(%23a)%22%20d%3D%22M532%20329c35%2018%2068%2041%2097%2068l9%206%2012%2012c3%203%206%206%2010%209%203%203%206%205%208%208%2036%2034%2036%2034%2056%2042l-3-3-17-17c1-5%202-8%205-13%200-1%200-1%202-4%201-2%201-4%202-5%201-2%202-3%202-5%2013-26%2025-51%2045-72%200-1%200-1%202-3%2024-26%2060-37%2094-39%2020-1%2039%201%2058%206%2019%206%2039%208%2058%202-1%206-3%2010-7%2014-3%202-6%204-9%205%201%201%202%201%203%202%2016%2011%2026%2024%2030%2044%203%2018%203%2018%200%2024h3c50-4%2050-4%2071%2010%202%202%202%202%203%207-5%205-10%206-16%208-31%209-53%2023-72%2049-1%201-2%202-3%204-24%2033-41%2070-57%20108-17%2042-39%2080-68%20114-1%201-1%202-2%202-10%2012-22%2024-34%2034-2%201-4%203-6%205-12%2010-24%2018-37%2026-1%201-3%202-4%203-73%2047-165%2069-251%2056-21-3-38%202-58%208-1%200-1%200-4%201-2%201-3%201-4%202-2%200-3%200-4%201-6%202-8%207-11%2013-4%207-8%2014-13%2020l-3%203c-9%2011-19%2023-34%2026-6%200-7%200-11-4-2-3-1-6-1-10v-3c-1%201-3%202-4%203-7%204-12%206-20%205-4-2-5-3-6-7%200-8%203-13%208-18h-3c-4-1-4-1-6-3-2-4-2-5-1-9%2017-29%2046-44%2077-53-17-3-37-6-53%202-2%202-4%205-6%207-4%206-9%2011-14%2016l-3%203c-12%2012-27%2025-45%2029-5%200-6%200-10-4-2-2-2-2-2-6%201-5%202-7%204-11-10%203-10%203-13%204-5%201-8%201-13%200-4-4-4-4-5-8%201-7%206-11%2011-16-2-1-3-1-5-2l-2-2c1-11%2011-18%2019-25%2018-16%2040-27%2063-35%205-2%209-4%2013-8l4-4c-2%200-3-1-5-1-18-4-34-10-50-21v-3h3c33-3%2064-17%2086-42%203-3%206-7%208-11%203-3%206-7%2010-10%202-3%204-5%206-8%206-7%2013-14%2019-21%202-1%203-2%204-3%207-7%2014-14%2022-20%202-2%204-4%206-5%2032-27%2068-49%20104-69l3%203c9%207%2020%2010%2032%2012-2-1-3-2-5-3-24-15-41-37-55-62%200-1%200-1-3-5-5-8-9-16-14-25-15-27-32-52-51-76-1-1-2-3-3-4-6-8-13-15-19-23-4-4-8-9-12-14-1-1-2-2-3-4-12-15-12-15-12-23%201-4%201-4%203-6%2025-15%2074%2011%2097%2022m288%2038-3%203c-16%2014-26%2035-27%2056%200%2015%201%2027%208%2040%201%201%201%202%202%203%2010%2018%2025%2029%2044%2038%202%200%203%201%205%201v2l-3%201c-43%2010-81%2041-108%2076-2%202-4%205-6%207-4%205-8%2011-12%2016-5%207-11%2014-17%2021-2%203-5%207-8%2010-47%2058-107%2090-180%20104-30%206-56%2019-81%2038-2%202-4%203-6%204-2%202-3%203-5%204%203%203%209%204%2013%206%207%202%2014%204%2021%207%2027%2010%2054%2017%2083%2020h4c80%207%20163-20%20228-65%201-1%202-2%204-3%2025-17%2050-37%2069-61%202-2%203-5%205-7%2028-32%2046-71%2062-109%2017-40%2036-78%2063-112-3-2-6-3-10-4-15-4-26-12-37-23%201-2%202-3%203-5%207-10%209-21%207-33-4-19-12-32-29-43-29-16-64-13-89%208%22%2F%3E%3Cpath%20fill%3D%22url(%23c)%22%20d%3D%22M985%20405h3c0%202%201%204%201%206h4c49-5%2049-5%2067%207%204%204%204%204%206%207-1%202-1%203-2%205-1%200-2%201-4%201-3%201-6%202-10%203l-9%203c-19%206-35%2015-49%2030l-3%203-5%205-6%206c-3-1-5-3-8-4%201-5%202-7%206-11l-12-3c0-1-1-3-1-4%201-1%201-2%202-3%203-5%205-9%206-14%201-2%201-3%202-5%202-6%202-6%202-8l3-3c1-3%201-5%202-8%201-5%202-8%205-13%22%2F%3E%3Cpath%20fill%3D%22url(%23d)%22%20d%3D%22M308%20782c1%200%201%201%202%201v4c1%201%203%201%204%202v2c2%200%203-1%205-1l2%202c8%208%2015%2011%2026%2011%203%201%207%203%2010%204h5l3%201c-2%208-8%2014-14%2020-2%203-3%205-5%207-13%2014-31%2031-51%2032-5%200-5%200-9-3-2-6%200-11%203-17q-4.5%200-9%203c-5%202-10%202-15%201-3-1-3-1-6-4-1-5%200-8%203-12%202-3%204-5%207-8l-6-3c0-2-1-4-1-6%2010-12%2021-23%2035-31h3v-2c3-1%205-2%208-3%22%2F%3E%3Cpath%20fill%3D%22url(%23e)%22%20d%3D%22M393%20824c1%201%202%201%203%202h4c6%201%207%203%2011%206%203%201%207%202%2010%203%201%201%202%201%204%202%203%201%203%201%208%202%206%201%207%202%2010%207l-1%203h-2c-1%202-1%203-2%205-9%2019-25%2045-45%2053-6%202-10%204-16%202-4-4-4-5-4-10%200-2%201-4%201-6-1%200-2%201-3%201-1%201-2%202-3%202-1%201-3%202-4%202-5%203-9%203-15%203-3-2-5-3-6-7%200-7%203-13%208-18-1%200-3-1-4-1-4-1-4-1-6-3-1-5%200-7%202-11%201-2%202-3%203-4s1-2%202-3l8-8c0-1%200-1%203-3%2023-22%2023-22%2034-19%22%2F%3E%3Cpath%20fill%3D%22%230e1827%22%20d%3D%22M880%20387c10%206%2019%2013%2023%2025%201%207%201%2012-2%2018-4%205-8%208-15%208-8%200-11-2-16-7-4-9-3-17%200-25%202-4%202-4%206-8h2c-4-6-10-8-17-10h-15c2-4%202-4%205-6%2010-3%2020%201%2029%205m-3%2016c-2%202-2%202-2%206s0%204%204%208c5-3%205-3%206-6%200-3%200-3-3-8Z%22%2F%3E%3C%2Fg%3E%3C%2Fsvg%3E%0A'

    const C = {
      bg: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bgSoft: 'var(--dsw-alias-bg-layer-2, #f5f5f5)',
      border: 'var(--dsw-alias-border-l2, #e5e5e5)',
      text: 'var(--dsw-alias-label-primary, #171717)',
      textMuted: 'var(--dsw-alias-label-secondary, #737373)',
      textFaint: 'var(--dsw-alias-label-tertiary, #a3a3a3)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
      error: 'var(--dsw-alias-state-error-primary, #dc2626)',
      success: 'var(--dsw-alias-state-business-primary, #15803d)',
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      radius: 'var(--dsw-radius-md, 8px)',
    }

    const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }
    const card = {
      border: `1px solid ${C.border}`,
      borderRadius: C.radius,
      background: C.bg,
      padding: 16,
      display: 'flex',
      flexDirection: 'column',
      gap: 12,
      fontSize: 13,
      color: C.text,
    }
    const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
    const col = { display: 'flex', flexDirection: 'column', gap: 6 }
    const muted = { color: C.textMuted, fontSize: 12 }
    const faint = { color: C.textFaint, fontSize: 12 }
    const mono = { ...MONO, fontSize: 12 }
    const sectionLabel = { ...muted, fontWeight: 600, marginBottom: 2 }
    const badge = (ok) => ({
      display: 'inline-block',
      padding: '1px 8px',
      borderRadius: 999,
      fontSize: 11,
      fontWeight: 600,
      color: ok ? C.success : C.error,
      background: ok ? 'rgba(21,128,61,0.1)' : 'rgba(220,38,38,0.1)',
    })
    const chip = {
      padding: '2px 8px',
      borderRadius: 999,
      background: C.bgSoft,
      border: `1px solid ${C.border}`,
      fontSize: 12,
    }
    const button = (primary) => ({
      border: `1px solid ${primary ? 'transparent' : C.border}`,
      background: primary ? C.brand : 'transparent',
      color: primary ? '#fff' : C.text,
      borderRadius: 6,
      padding: '5px 12px',
      fontSize: 12,
      cursor: 'pointer',
      fontFamily: 'inherit',
    })
    const input = {
      boxSizing: 'border-box',
      width: '100%',
      padding: '6px 8px',
      borderRadius: 6,
      border: `1px solid ${C.border}`,
      background: C.bg,
      color: C.text,
      font: 'inherit',
      ...MONO,
      fontSize: 12,
      outline: 'none',
    }
    const textarea = { ...input, resize: 'vertical', minHeight: 54, lineHeight: 1.5 }
    const noticeStyle = (kind) => ({
      fontSize: 12,
      lineHeight: 1.6,
      padding: '6px 10px',
      borderRadius: 6,
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      color: kind === 'err' ? C.error : C.success,
      background: kind === 'err' ? 'rgba(220,38,38,0.08)' : 'rgba(21,128,61,0.08)',
    })
    const divider = { borderTop: `1px solid ${C.border}`, margin: '2px 0' }
    const modelRowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      padding: '4px 0',
      borderTop: `1px solid ${C.border}`,
    }
    const check = { width: 15, height: 15, margin: 0, flex: 'none', cursor: 'pointer', accentColor: C.brand }

    /** 拉一个 JSON GET；非 2xx 抛错。 */
    async function getJson(path) {
      const response = await fetch(path, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    /** 发一个 JSON POST；非 2xx 抛错。 */
    async function postJson(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    /** 金额：余额两位小数，小于 1 分钱的今日花费多给两位，免得显示成 ¥0.00。 */
    function fmtCny(value, cost = false) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—'
      const digits = cost && Math.abs(value) < 0.01 ? 4 : 2
      return `¥${value.toFixed(digits)}`
    }

    /** 剩余时长的人类可读形式。 */
    function humanLeft(ms) {
      if (ms <= 0) return '已过期'
      const hours = Math.floor(ms / 3_600_000)
      if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
      const minutes = Math.floor((ms % 3_600_000) / 60_000)
      return hours > 0 ? `${hours} 小时 ${minutes} 分` : `${minutes} 分`
    }

    /** 过期时刻 → 「2026-12-11 20:00（剩余 3 小时）」；无过期时间时返回「未知」。 */
    function fmtExpiry(expiresAt, now) {
      if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return '未知'
      const when = new Date(expiresAt)
      const label = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
      return `${label}（${humanLeft(expiresAt - now)}）`
    }

    /** 时刻 → 本地 `HH:MM:SS`。 */
    function fmtClock(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—'
      const date = new Date(ms)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`
    }

    /** 凭证来源的界面文案。 */
    function sourceLabel(source) {
      if (source === 'plugin-file') return '本机 key 文件'
      if (source === 'env') return '环境变量'
      if (source === 'credentials-file') return '.credentials.yaml'
      return '未配置'
    }

    /** 标题行左侧的图标。 */
    function PenguinMark({ size = 20 }) {
      return h('img', {
        src: PENGUIN_ICON_DATA_URI,
        width: size,
        height: size,
        alt: '',
        'aria-hidden': 'true',
        style: { display: 'block', flex: 'none', borderRadius: 6 },
      })
    }

    /** 设置卡片：key / cookie / 账户 / 模型开关 / 连通性测试。 */
    function PenguinCard() {
      const [status, setStatus] = React.useState(null)
      const [statusError, setStatusError] = React.useState(null)
      const [account, setAccount] = React.useState(null)
      const [accountLoading, setAccountLoading] = React.useState(false)
      const [keyDraft, setKeyDraft] = React.useState('')
      const [cookieDraft, setCookieDraft] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [remote, setRemote] = React.useState(null)
      const [test, setTest] = React.useState(null)
      const [now, setNow] = React.useState(() => Date.now())

      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000)
        return () => clearInterval(timer)
      }, [])

      const refreshStatus = React.useCallback(async () => {
        try {
          const next = await getJson('/api/penguin/status')
          setStatus(next)
          setStatusError(null)
        } catch (error) {
          setStatusError(error instanceof Error ? error.message : String(error))
        }
      }, [])

      const refreshAccount = React.useCallback(async (force = false) => {
        setAccountLoading(true)
        try {
          setAccount(await getJson(`/api/penguin/account${force ? '?force=1' : ''}`))
        } catch (error) {
          // 账户是附加信息：失败只影响这一段，不给整张卡片打错误状态。
          setAccount({ configured: false, error: error instanceof Error ? error.message : String(error) })
        } finally {
          setAccountLoading(false)
        }
      }, [])

      React.useEffect(() => {
        void refreshStatus()
        void refreshAccount()
      }, [refreshStatus, refreshAccount])

      const configured = status?.credential?.configured === true
      const sessionConfigured = status?.session?.configured === true
      const models = status?.models ?? []
      const enabledCount = models.filter(model => !model.disabled).length
      const catalogSource = status?.catalogSource === 'remote' ? 'remote' : 'fallback'

      const saveKey = async () => {
        setBusy('key')
        setNotice(null)
        try {
          const result = await postJson('/api/penguin/key', { apiKey: keyDraft })
          if (result.ok === true) {
            setKeyDraft('')
            setStatus(result.status ?? null)
            setNotice({ kind: 'ok', text: 'API key 已保存到本机 key 文件。' })
          } else {
            setNotice({ kind: 'err', text: result.error ?? '保存失败' })
          }
        } catch (error) {
          setNotice({ kind: 'err', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const clearKey = async () => {
        setBusy('key')
        setNotice(null)
        try {
          const result = await postJson('/api/penguin/key', { clear: true })
          setStatus(result.status ?? null)
          setNotice({ kind: 'ok', text: '已清除本机 key 文件（环境变量/.credentials.yaml 仍可能提供 key）。' })
        } catch (error) {
          setNotice({ kind: 'err', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const saveCookie = async () => {
        setBusy('session')
        setNotice(null)
        try {
          const result = await postJson('/api/penguin/session', { cookie: cookieDraft })
          if (result.ok === true) {
            setCookieDraft('')
            setStatus(result.status ?? null)
            setNotice({ kind: 'ok', text: '网页 cookie 已保存，正在读取账户…' })
            void refreshAccount(true)
          } else {
            // 失败时服务端带回当前状态（原有 cookie 未被改动）：同步刷新卡片，别停在旧值上。
            if (result.status !== undefined) setStatus(result.status)
            else void refreshStatus()
            setNotice({ kind: 'err', text: result.error ?? '保存失败' })
          }
        } catch (error) {
          setNotice({ kind: 'err', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const clearCookie = async () => {
        setBusy('session')
        setNotice(null)
        try {
          const result = await postJson('/api/penguin/session', { clear: true })
          setStatus(result.status ?? null)
          setAccount({ configured: false })
          setNotice({ kind: 'ok', text: '已清除网页 cookie。' })
        } catch (error) {
          setNotice({ kind: 'err', text: error.message })
        } finally {
          setBusy('')
        }
      }

      const toggleModel = async (id, disabled) => {
        setBusy(`model:${id}`)
        setNotice(null)
        try {
          const enabledModels = models
            .filter(model => (model.id === id ? !disabled : !model.disabled))
            .map(model => model.id)
          const result = await postJson('/api/penguin/enabled-models', { enabledModels })
          const blocked = new Set(
            (result.selection?.choices ?? []).filter(choice => choice.enabled !== true).map(choice => choice.id),
          )
          setStatus(prev => prev === null ? prev : {
            ...prev,
            models: prev.models.map(model => ({ ...model, disabled: blocked.has(model.id) })),
            enabledCount: prev.models.filter(model => !blocked.has(model.id)).length,
          })
        } catch (error) {
          setNotice({ kind: 'err', text: `保存模型开关失败：${error.message}` })
        } finally {
          setBusy('')
        }
      }

      const refreshModels = async () => {
        setBusy('models')
        setRemote(null)
        try {
          const result = await postJson('/api/penguin/models')
          setRemote(result)
          // 目录可能新增/变少了模型：同步刷新卡片（列表、来源、计数）。
          await refreshStatus()
        } catch (error) {
          setRemote({ ok: false, error: error.message })
        } finally {
          setBusy('')
        }
      }

      const runTest = async () => {
        setBusy('test')
        setTest(null)
        try {
          setTest(await postJson('/api/penguin/test', {}))
        } catch (error) {
          setTest({ ok: false, error: error.message })
        } finally {
          setBusy('')
        }
      }

      const accountUser = account?.user ?? null
      const accountPrefixes = account?.apiKeyPrefixes ?? []

      return h('div', { style: card },
        h('div', { style: row },
          h(PenguinMark, { size: 22 }),
          h('strong', { style: { fontSize: 14 } }, 'Penguin Go · MMSP'),
          status === null && statusError === null ? h('span', { style: muted }, '读取中…') : null,
          statusError !== null ? h('span', { style: badge(false) }, `状态读取失败：${statusError}`) : null,
          status !== null ? h('span', { style: badge(configured) }, configured ? 'key 已配置' : 'key 未配置') : null,
          status !== null ? h('span', { style: badge(sessionConfigured) }, sessionConfigured ? 'cookie 已配置' : 'cookie 未配置') : null,
        ),
        h('div', { style: row },
          h('span', { style: muted }, '端点'),
          h('code', { style: mono }, status?.baseUrl ?? 'https://go.penguin.ooo/api/v1'),
        ),
        h('div', { style: row },
          h('span', { style: muted }, '凭证'),
          h('code', { style: mono }, sourceLabel(status?.credential?.source)),
          status?.credential?.maskedKey !== undefined && status?.credential?.maskedKey !== ''
            ? h('code', { style: { ...mono, color: C.textMuted } }, status.credential.maskedKey)
            : null,
          configured ? null : h('span', { style: { color: C.error, fontSize: 12 } }, status?.hint ?? ''),
        ),

        h('div', { style: divider }),
        // ── API key ──────────────────────────────────────────
        h('div', { style: col },
          h('div', { style: sectionLabel }, 'API key'),
          h('div', { style: faint }, `保存到 ${status?.authFile ?? '$DSH_HOME/.penguin-auth.json'}（0600）。保存前会用 /api/v1/models 验一次（免费）。`),
          h('input', {
            type: 'password',
            value: keyDraft,
            placeholder: 'ep_…（粘贴后保存）',
            autoComplete: 'off',
            spellCheck: false,
            style: input,
            onChange: event => setKeyDraft(event.target.value),
          }),
          h('div', { style: row },
            h('button', {
              type: 'button',
              style: button(true),
              disabled: busy !== '' || keyDraft.trim() === '',
              onClick: () => void saveKey(),
            }, busy === 'key' ? '验证并保存中…' : '保存 key'),
            h('button', {
              type: 'button',
              style: button(false),
              disabled: busy !== '',
              onClick: () => void clearKey(),
            }, '清除 key'),
          ),
        ),

        h('div', { style: divider }),
        // ── 网页 cookie ──────────────────────────────────────
        h('div', { style: col },
          h('div', { style: sectionLabel }, '网页 cookie（只读账户信息用）'),
          h('div', { style: faint },
            `浏览器里复制 relay_session 的值（或整条 relay_session=…），保存到 ${status?.sessionFile ?? '$DSH_HOME/.penguin-session.json'}。保存前会用 /api/session 验一次。`,
          ),
          h('textarea', {
            value: cookieDraft,
            placeholder: 'relay_session=eyJ…（或只粘 eyJ… 的值）',
            spellCheck: false,
            autoComplete: 'off',
            style: textarea,
            onChange: event => setCookieDraft(event.target.value),
          }),
          h('div', { style: row },
            h('button', {
              type: 'button',
              style: button(true),
              disabled: busy !== '' || cookieDraft.trim() === '',
              onClick: () => void saveCookie(),
            }, busy === 'session' ? '验证并保存中…' : '保存 cookie'),
            h('button', {
              type: 'button',
              style: button(false),
              disabled: busy !== '',
              onClick: () => void clearCookie(),
            }, '清除 cookie'),
            h('span', { style: muted }, '到期：'),
            h('code', { style: mono }, sessionConfigured ? fmtExpiry(status?.session?.expiresAt, now) : '未保存'),
          ),
        ),

        h('div', { style: divider }),
        // ── 账户 ─────────────────────────────────────────────
        h('div', { style: col },
          h('div', { style: row },
            h('div', { style: sectionLabel }, '账户'),
            h('button', {
              type: 'button',
              style: button(false),
              disabled: accountLoading || busy !== '',
              onClick: () => void refreshAccount(true),
            }, accountLoading ? '读取中…' : '刷新'),
          ),
          sessionConfigured ? null : h('div', { style: faint }, '未保存网页 cookie，账户信息不可用。'),
          h('div', { style: col },
            h('div', { style: row },
              h('span', { style: muted }, '用户名'),
              h('span', {}, accountUser?.username || '—'),
              h('span', { style: muted, marginLeft: 8 }, '会员'),
              h('span', {}, accountUser?.membershipTier || '—'),
            ),
            // 金额按上游网页的口径标注：通用余额与 Gemini 专用额度是两个池子，
            // Gemini 系模型先从专用额度扣，混着叫「余额」会看错。
            h('div', { style: row },
              h('span', { style: muted }, '通用余额'),
              h('strong', { style: { fontSize: 16 } }, fmtCny(account?.balanceCNY)),
              typeof account?.googleCreditCNY === 'number'
                ? h('span', { style: muted, marginLeft: 8 }, 'Gemini 专用额度')
                : null,
              typeof account?.googleCreditCNY === 'number'
                ? h('strong', {}, fmtCny(account.googleCreditCNY))
                : null,
              h('span', { style: muted, marginLeft: 8 }, '今日花费'),
              h('strong', {}, fmtCny(account?.todayCostCNY, true)),
              h('span', { style: muted, marginLeft: 8 }, `今日请求 ${account?.todayRequests ?? '—'}`),
            ),
            accountPrefixes.length > 0
              ? h('div', { style: row },
                h('span', { style: muted }, '上游 key 前缀'),
                ...accountPrefixes.map(prefix => h('code', { key: prefix, style: { ...mono, color: C.textMuted } }, prefix)),
              )
              : null,
            account?.error !== undefined
              ? h('div', { style: { ...muted, color: C.error } }, `账户读取有失败项：${account.error}`)
              : null,
            h('div', { style: faint }, `数据时间 ${fmtClock(account?.asOf)}（成功结果缓存 60s；失败保留上次成功的数字）`),
          ),
        ),

        h('div', { style: divider }),
        // ── 模型开关 ─────────────────────────────────────────
        h('div', { style: col },
          h('div', { style: row },
            h('div', { style: sectionLabel }, '模型'),
            h('span', { style: chip }, `启用 ${enabledCount} / ${models.length}`),
            h('span', { style: chip }, catalogSource === 'remote'
              ? `远端目录 ${models.length} 个`
              : `内置兜底 ${models.length} 个`),
            h('button', {
              type: 'button',
              style: button(false),
              disabled: busy !== '',
              onClick: () => void refreshModels(),
            }, busy === 'models' ? '刷新中…' : '刷新目录'),
          ),
          h('div', { style: faint }, catalogSource === 'remote'
            ? `目录来自 GET /api/v1/models（远端，缓存 5 分钟）；最近一次成功拉取 ${fmtClock(status?.catalogFetchedAt)}。`
            : '目录来自内置兜底清单：尚未拉到远端目录（缺 key 或请求失败），保存 key 后会自动重拉。'),
          h('div', { style: faint }, '禁用只影响模型选择器，不拦截请求：已保存的会话仍能用被禁用的模型继续对话。'),
          h('div', { style: col },
            ...models.map(model => h('div', { key: model.id, style: { ...modelRowStyle, opacity: model.disabled ? 0.55 : 1 } },
              h('input', {
                type: 'checkbox',
                checked: !model.disabled,
                disabled: busy !== '',
                'aria-label': `${model.name} 启用`,
                style: check,
                onChange: event => void toggleModel(model.id, !event.target.checked),
              }),
              h('span', { style: { minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
                h('span', {}, model.name),
                h('code', { style: { ...mono, color: C.textMuted } }, model.id),
                h('span', { style: faint }, `上下文 ${Math.round(model.contextWindow / 1024)}K · 输出 ${Math.round(model.maxTokens / 1024)}K`),
              ),
            )),
          ),
        ),

        h('div', { style: divider }),
        // ── 连通性 ───────────────────────────────────────────
        h('div', { style: row },
          h('button', {
            type: 'button',
            style: button(true),
            disabled: busy !== '',
            onClick: () => void runTest(),
          }, busy === 'test' ? '测试中…' : '测试连接'),
        ),
        h('div', { style: { ...muted, lineHeight: 1.5 } },
          '协议：MMSP。非 VIP key 只能走 /api/v1/stream，原生 OpenAI / Responses 会返回 403 vip_required。',
        ),
        test === null ? null : h('div', {
          style: { ...(test.ok ? { color: C.success } : { color: C.error }), fontSize: 12, lineHeight: 1.6 },
        },
          test.ok
            ? `连通正常 · ${test.model} · 首字 ${test.ttftMs ?? '-'}ms · 总 ${test.totalMs}ms · 回复：${JSON.stringify(test.text).slice(0, 120)}`
            : `失败：${test.error}`,
        ),
        remote === null ? null : h('div', { style: { ...muted, lineHeight: 1.6 } },
          remote.ok
            ? `目录已刷新：远端 ${remote.count} 个对话模型（${fmtClock(remote.fetchedAt)}）。`
            : `目录刷新失败：${remote.error ?? '未知错误'}（继续使用${remote.source === 'fallback' ? '内置兜底清单' : '上次成功拉到的目录'}）`,
        ),
        notice == null ? null : h('div', { style: noticeStyle(notice.kind) }, notice.text),
      )
    }

    /** 弹窗里的图标按钮：24×24，与 loomy / buddy 等插件的输入框图标同尺寸。 */
    const badgeRoot = { position: 'relative', display: 'inline-flex', flex: 'none' }
    const badgeButton = (open, disabled) => ({
      appearance: 'none',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 24,
      height: 24,
      padding: 0,
      border: 0,
      borderRadius: 6,
      background: open ? C.bgSoft : 'transparent',
      color: open ? C.text : C.textFaint,
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      font: 'inherit',
    })
    /** 未配置 key 时图标右上角的提醒点；正常状态不出现。 */
    const badgeDot = {
      position: 'absolute',
      top: 1,
      right: 1,
      width: 6,
      height: 6,
      borderRadius: '50%',
      background: C.error,
      boxShadow: `0 0 0 2px ${C.bg}`,
      pointerEvents: 'none',
    }
    const panel = {
      position: 'absolute',
      bottom: 'calc(100% + 6px)',
      // 这个槽位靠右对齐（输入框 trailing 区），向右展开会越出卡片，因此反向锚定。
      right: 0,
      zIndex: 20,
      boxSizing: 'border-box',
      width: 248,
      padding: '10px 12px',
      border: `0.5px solid ${C.border}`,
      borderRadius: 10,
      background: C.bg,
      boxShadow: '0 8px 24px rgba(0,0,0,0.28)',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
      fontSize: 12,
      lineHeight: 1.6,
      color: C.text,
      textAlign: 'left',
      whiteSpace: 'normal',
      cursor: 'default',
    }
    const panelHead = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }
    const panelTitle = { fontSize: 12, fontWeight: 600, lineHeight: 1.5, color: C.text }
    const panelRefresh = (busy) => ({
      appearance: 'none',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 20,
      height: 20,
      padding: 0,
      border: 0,
      borderRadius: 5,
      background: 'transparent',
      color: C.textFaint,
      fontSize: 13,
      lineHeight: 1,
      cursor: busy ? 'default' : 'pointer',
      opacity: busy ? 0.5 : 1,
      font: 'inherit',
    })
    const panelRow = { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }
    const panelLabel = { color: C.textMuted, flex: 'none' }
    const panelValue = {
      color: C.text,
      fontVariantNumeric: 'tabular-nums',
      fontWeight: 500,
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    }
    const panelFoot = { margin: 0, color: C.textFaint, fontSize: 11, lineHeight: 1.5 }

    /**
     * 输入框右侧图标：点一下开弹窗，显示当前模型、key/登录态、余额与今日花费。
     *
     * 与 loomy / buddy 等插件同形状：工具栏里只放 24×24 的图标，读数全在弹窗里。
     * 弹窗打开时才问宿主（`/api/penguin/status` + `/api/penguin/account`），
     * 所以不轮询、不占输入框宽度；关闭后再打开会先用上次读数占位、随即重新拉。
     * 只在当前模型走 `penguin` 路由时渲染（与 `dsh-raccoon-connect` 的徽标同口径）。
     */
    function PenguinComposerBadge({ locked, sessionId, directoryFor }) {
      const [open, setOpen] = React.useState(false)
      const [status, setStatus] = React.useState(null)
      const [account, setAccount] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const root = React.useRef(null)

      const directory = sessionId === undefined || directoryFor === undefined
        ? undefined
        : directoryFor(sessionId)

      const subscribe = React.useCallback(
        listener => (typeof directory?.subscribe === 'function' ? directory.subscribe(listener) : () => undefined),
        [directory],
      )
      const getCurrent = React.useCallback(
        () => (typeof directory?.getSnapshot === 'function' ? directory.getSnapshot()?.current ?? null : null),
        [directory],
      )
      const current = React.useSyncExternalStore(subscribe, getCurrent)
      // 与兄弟插件一致：目录缺失或当前 provider 不是 penguin 时不渲染，也不发请求。
      const mine = current?.provider === 'penguin'

      const load = React.useCallback(async () => {
        setBusy(true)
        setError(null)
        try {
          const [nextStatus, nextAccount] = await Promise.all([
            getJson('/api/penguin/status').catch(() => null),
            getJson('/api/penguin/account').catch(() => null),
          ])
          if (nextStatus !== null) setStatus(nextStatus)
          if (nextAccount !== null) setAccount(nextAccount)
          if (nextStatus === null && nextAccount === null) setError('宿主路由没有响应，请查看 DSH 日志。')
        } finally {
          setBusy(false)
        }
      }, [])

      // 打开时才拉；不是 penguin 会话时不发任何请求。
      React.useEffect(() => {
        if (!open || !mine) return
        void load()
      }, [load, mine, open])

      // 选中别的 provider 时不留下描述上一个模型的弹窗。
      React.useEffect(() => {
        if (!mine) setOpen(false)
      }, [mine])

      // 点弹窗外面或按 Esc 关闭：输入框在可滚动容器里，document 上的 pointerdown 比 focusout 可靠。
      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (root.current !== null && !root.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (!mine) return null

      const configured = status === null ? undefined : status?.credential?.configured === true
      const sessionExpiry = status?.session?.expiresAt
      const sessionLeft = typeof sessionExpiry === 'number' ? humanLeft(sessionExpiry - Date.now()) : null
      const modelId = current?.model
      const model = (status?.models ?? []).find(item => item.id === modelId)
      const modelLabel = model?.name ?? modelId ?? 'Penguin Go'

      const row = (label, value, key, extra) => h('div', { style: panelRow, key },
        h('span', { style: panelLabel }, label),
        h('span', { style: { ...panelValue, ...(extra ?? {}) } }, value),
      )

      // Gemini 系模型先从「专用额度」扣（网页上的 Gemini 专用额度），与通用余额分开记，
      // 所以只有上游给了这个池子才显示这一行。
      const googleCredit = account?.googleCreditCNY

      const rows = [
        row('账户', account?.user?.username ?? '未登录', 'user'),
        row('通用余额', fmtCny(account?.balanceCNY), 'balance'),
        ...(typeof googleCredit === 'number' ? [row('Gemini 专用额度', fmtCny(googleCredit), 'google')] : []),
        row('今日花费', fmtCny(account?.todayCostCNY, true), 'today'),
        row('今日请求', account?.todayRequests == null ? '—' : String(account.todayRequests), 'requests'),
        row('当前模型', modelLabel, 'model'),
        row('API key', configured === true ? (status?.credential?.maskedKey ?? '已配置') : configured === false ? '未配置' : '—', 'key'),
        row('登录态', status === null ? '—' : status?.session?.configured !== true ? '未配置' : sessionLeft === null ? '未知' : `剩余 ${sessionLeft}`, 'session'),
      ]

      const body = account === null && status === null
        ? [h('div', { style: panelFoot, key: 'empty' }, busy ? '读取中…' : '没有数据。')]
        : rows

      // `account.error` 是宿主契约里的部分失败（上游 401 / 超时），HTTP 仍是 200：
      // 不显示就会被误读成「没登录」，设置卡片里同样会展示它。
      const foot = error !== null
        ? h('p', { style: { ...panelFoot, color: C.error } }, error)
        : typeof account?.error === 'string'
          ? h('p', { style: { ...panelFoot, color: C.warn } }, account.error)
          : configured === false
            ? h('p', { style: { ...panelFoot, color: C.warn } }, 'API key 未配置：到 设置 → 插件 → Penguin Go 里填。')
            : h('p', { style: panelFoot },
              account?.asOf ? `更新于 ${fmtClock(account.asOf)} · 60 秒缓存` : '—')

      return h('div', { style: badgeRoot, ref: root },
        h('button', {
          type: 'button',
          title: 'Penguin Go',
          'aria-label': 'Penguin Go 账户',
          'aria-expanded': open,
          disabled: locked === true,
          onClick: () => setOpen(value => !value),
          style: badgeButton(open, locked === true),
        },
          h('img', {
            src: PENGUIN_ICON_DATA_URI,
            alt: '',
            'aria-hidden': 'true',
            style: { width: 16, height: 16, display: 'block', flex: 'none', borderRadius: 4 },
          }),
          configured === false ? h('span', { 'aria-hidden': 'true', style: badgeDot }) : null,
        ),
        open
          ? h('div', { style: panel, role: 'dialog', 'aria-label': 'Penguin Go 账户' },
            h('div', { style: panelHead },
              h('span', { style: panelTitle }, 'Penguin Go'),
              h('button', {
                type: 'button',
                title: '刷新',
                'aria-label': '刷新',
                disabled: busy,
                onClick: () => void load(),
                style: panelRefresh(busy),
              }, '↻'),
            ),
            ...(body),
            foot,
          )
          : null,
      )
    }

    /** 客户端入口：设置卡片 + 输入框徽标。 */
    const name = 'dsh-penguin-connect-client'
    const inject = ['slots']

    /**
     * @param {object} ctx - 浏览器侧 cordis 上下文。
     */
    function apply(ctx) {
      try {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-penguin-connect',
        }, () => h(PenguinCard)))
      } catch (error) {
        console.error('[dsh-penguin-connect] 配置卡片注册失败：', error)
      }

      try {
        // 不把 modelDirectories 写进插件级 inject：服务缺失时整条徽标注册就会失败。
        // 这里的 getter 每次渲染现取，服务晚到也能接上；取不到就退回不渲染（见组件注释）。
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-penguin-connect:status',
          order: 130,
          inject: () => ({
            directoryFor: sessionId => {
              try {
                const directories = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : undefined
                return directories?.directoryFor?.(sessionId)?.store
              } catch {
                return undefined
              }
            },
          }),
        }, PenguinComposerBadge))
      } catch (error) {
        console.error('[dsh-penguin-connect] 输入框徽标注册失败：', error)
      }
    }

    exports.PENGUIN_ICON_DATA_URI = PENGUIN_ICON_DATA_URI
    exports.PenguinCard = PenguinCard
    exports.PenguinComposerBadge = PenguinComposerBadge
    exports.apply = apply
    exports.inject = inject
    exports.name = name

    return module.exports
  },
})