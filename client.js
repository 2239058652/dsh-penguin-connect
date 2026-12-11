/**
 * 浏览器半身：在「Plugins → dsh-penguin-connect」详情页渲染配置卡片。
 *
 * 数据一律走宿主同源路由（lib/web.mjs），浏览器侧不接触 API key：
 * - GET /api/penguin/status   凭证状态、端点和模型清单
 * - POST /api/penguin/models  远端模型目录（只读）
 * - POST /api/penguin/test    发一条最小 MMSP 请求验证连通性（会消耗极少量额度）
 */
window.__ModuleLoader__.load({
  id: 'dsh-penguin-connect',
  factory(require) {
    const React = require('react')
    const h = React.createElement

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
      radius: 'var(--dsw-radius-md, 8px)',
    }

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
    const muted = { color: C.textMuted, fontSize: 12 }
    const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12 }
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

    function useJson() {
      const [state, setState] = React.useState({ loading: true, data: null, error: null })
      React.useEffect(() => {
        let alive = true
        fetch('/api/penguin/status', { headers: { accept: 'application/json' }, cache: 'no-store' })
          .then(res => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
          .then(data => alive && setState({ loading: false, data, error: null }))
          .catch(error => alive && setState({ loading: false, data: null, error: error.message }))
        return () => {
          alive = false
        }
      }, [])
      return state
    }

    async function postJson(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    function PenguinCard() {
      const status = useJson()
      const [remote, setRemote] = React.useState(null)
      const [test, setTest] = React.useState(null)
      const [busy, setBusy] = React.useState('')

      const data = status.data
      const configured = data?.credential?.configured === true
      const sourceLabel = data?.credential?.source === 'credentials-file'
        ? (data?.credentialsFile ?? '~/.dsh/.credentials.yaml')
        : data?.credential?.source === 'env' ? '环境变量' : '未配置'

      const refreshModels = async () => {
        setBusy('models')
        setRemote(null)
        try {
          setRemote(await postJson('/api/penguin/models'))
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

      return h('div', { style: card },
        h('div', { style: row },
          h('strong', { style: { fontSize: 14 } }, 'Penguin Go · MMSP'),
          status.loading ? h('span', { style: muted }, '读取中…') : null,
          status.error !== null ? h('span', { style: { ...badge(false), } }, `状态读取失败：${status.error}`) : null,
          data !== null ? h('span', { style: badge(configured) }, configured ? '已配置' : '未配置') : null,
        ),
        h('div', { style: row },
          h('span', { style: muted }, '端点'),
          h('code', { style: mono }, data?.baseUrl ?? 'https://go.penguin.ooo/api/v1'),
        ),
        h('div', { style: row },
          h('span', { style: muted }, '凭证'),
          h('code', { style: mono }, sourceLabel),
          configured ? null : h('span', { style: { color: C.error, fontSize: 12 } }, data?.hint ?? ''),
        ),
        h('div', { style: row },
          h('span', { style: muted }, '模型'),
          ...(data?.models ?? []).map(model => h('span', { key: model.id, style: chip }, `${model.name} (${model.id})`)),
        ),
        h('div', { style: { ...muted, lineHeight: 1.5 } },
          '协议：MMSP。非 VIP key 只能走 /api/v1/stream，原生 OpenAI / Responses 会返回 403 vip_required。',
        ),
        h('div', { style: row },
          h('button', { type: 'button', style: button(true), disabled: busy !== '', onClick: runTest },
            busy === 'test' ? '测试中…' : '测试连接'),
          h('button', { type: 'button', style: button(false), disabled: busy !== '', onClick: refreshModels },
            busy === 'models' ? '读取中…' : '列远端模型'),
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
            ? `远端 ${remote.count} 个模型：${remote.models.map(model => model.id).join(', ')}`
            : `读取失败：${remote.error}`,
        ),
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      try {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-penguin-connect',
        }, () => h(PenguinCard)))
      } catch (error) {
        console.error('[dsh-penguin-connect] 配置卡片注册失败：', error)
      }
    }

    return { apply, inject, name: 'dsh-penguin-connect-client' }
  },
})
