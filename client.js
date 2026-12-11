/**
 * 浏览器半身：设置卡片 + 输入框徽标。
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
    const PENGUIN_ICON_DATA_URI = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%20128%20128%22%20width%3D%22128%22%20height%3D%22128%22%20role%3D%22img%22%20aria-label%3D%22Penguin%20Go%22%3E%20%3Cdefs%3E%20%3ClinearGradient%20id%3D%22bg%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%20%3Cstop%20offset%3D%220%22%20stop-color%3D%22%230b1c2c%22%2F%3E%20%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23123a5c%22%2F%3E%20%3C%2FlinearGradient%3E%20%3C%2Fdefs%3E%20%3Crect%20width%3D%22128%22%20height%3D%22128%22%20rx%3D%2226%22%20fill%3D%22url(%23bg)%22%2F%3E%20%3Cellipse%20cx%3D%2264%22%20cy%3D%2270%22%20rx%3D%2240%22%20ry%3D%2244%22%20fill%3D%22%2310222f%22%2F%3E%20%3Cellipse%20cx%3D%2264%22%20cy%3D%2278%22%20rx%3D%2227%22%20ry%3D%2234%22%20fill%3D%22%23f4f7fa%22%2F%3E%20%3Cpath%20d%3D%22M30%2074c-12%204-17%2013-16%2022%206-6%2011-9%2017-9z%22%20fill%3D%22%2310222f%22%2F%3E%20%3Cpath%20d%3D%22M98%2074c12%204%2017%2013%2016%2022-6-6-11-9-17-9z%22%20fill%3D%22%2310222f%22%2F%3E%20%3Ccircle%20cx%3D%2252%22%20cy%3D%2252%22%20r%3D%224.4%22%20fill%3D%22%23f4f7fa%22%2F%3E%20%3Ccircle%20cx%3D%2276%22%20cy%3D%2252%22%20r%3D%224.4%22%20fill%3D%22%23f4f7fa%22%2F%3E%20%3Ccircle%20cx%3D%2252%22%20cy%3D%2252%22%20r%3D%222%22%20fill%3D%22%230b1c2c%22%2F%3E%20%3Ccircle%20cx%3D%2276%22%20cy%3D%2252%22%20r%3D%222%22%20fill%3D%22%230b1c2c%22%2F%3E%20%3Cpath%20d%3D%22M64%2058l8%205-8%205z%22%20fill%3D%22%23f2a03d%22%2F%3E%20%3Cpath%20d%3D%22M46%20100c6%205%2030%205%2036%200v8c-8%204-28%204-36%200z%22%20fill%3D%22%23f2a03d%22%20opacity%3D%22.35%22%2F%3E%20%3Crect%20x%3D%2246%22%20y%3D%22108%22%20width%3D%2236%22%20height%3D%226%22%20rx%3D%223%22%20fill%3D%22%23f2a03d%22%2F%3E%20%3C%2Fsvg%3E'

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
            h('div', { style: row },
              h('span', { style: muted }, '余额'),
              h('strong', { style: { fontSize: 16 } }, fmtCny(account?.balanceCNY)),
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

    /**
     * 输入框右侧徽标：当前模型 + key/连接状态 + 余额/今日花费。
     *
     * 账户数据懒加载且不阻塞输入框：首次渲染只用占位符，请求回来再填；
     * 失败保持占位（点一下徽标重试）。只在当前模型走 `penguin` 路由时渲染
     * （与 `dsh-raccoon-connect` 的徽标同口径）；取不到模型目录或当前 provider
     * 不是 penguin 时不渲染，也不发任何请求。
     */
    function PenguinComposerBadge({ locked, sessionId, directoryFor }) {
      const [status, setStatus] = React.useState(null)
      const [account, setAccount] = React.useState(null)
      const [loading, setLoading] = React.useState(false)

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
        setLoading(true)
        try {
          const nextStatus = await getJson('/api/penguin/status').catch(() => null)
          if (nextStatus !== null) setStatus(nextStatus)
          const nextAccount = await getJson('/api/penguin/account').catch(() => null)
          if (nextAccount !== null) setAccount(nextAccount)
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        // 不是 penguin 会话就不拉数据：hooks 照常调用，请求放进 mine 分支。
        if (!mine) return
        // 懒加载：不 await、不阻塞输入框；失败保持占位。
        void load()
      }, [load, mine])

      if (!mine) return null

      const configured = status?.credential?.configured === true
      const modelId = current?.model
      const model = (status?.models ?? []).find(item => item.id === modelId)
      const modelLabel = model?.name ?? modelId ?? 'Penguin Go'
      const balance = fmtCny(account?.balanceCNY)
      const today = fmtCny(account?.todayCostCNY, true)
      const title = [
        'Penguin Go',
        status === null ? '状态读取中…' : configured ? `key: ${status?.credential?.maskedKey ?? '已配置'}` : 'key 未配置',
        account === null ? '账户读取中…' : `余额 ${balance}，今日花费 ${today}`,
        '点击刷新',
      ].filter(part => part !== '').join(' · ')

      return h('button', {
        type: 'button',
        title,
        'aria-label': title,
        disabled: locked === true,
        onClick: () => void load(),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '2px 8px',
          borderRadius: 999,
          border: `1px solid ${C.border}`,
          background: 'transparent',
          color: C.textMuted,
          font: 'inherit',
          fontSize: 12,
          lineHeight: '18px',
          cursor: locked === true ? 'default' : 'pointer',
          whiteSpace: 'nowrap',
          maxWidth: 360,
          overflow: 'hidden',
        },
      },
        h('span', {
          'aria-hidden': 'true',
          style: {
            width: 7,
            height: 7,
            borderRadius: '50%',
            flex: 'none',
            background: configured ? C.success : C.error,
            opacity: loading ? 0.4 : 1,
          },
        }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, modelLabel),
        h('span', { style: { color: C.textFaint } }, '·'),
        h('span', null, account === null ? '¥—' : balance),
        h('span', { style: { color: C.textFaint } }, `今日 ${account === null ? '—' : today}`),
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