window.__ModuleLoader__.load({
  id: 'dsh-subscriptions-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React
    const inject = ['slots', 'locale', 'connection']
    const CHANNEL = '/subscriptions-lite'
    const CURSOR = '/cursor-subscription'
    const XAI = '/xai-subscription'

    const dict = {
      zh: {
        nav: '订阅接入',
        title: '订阅接入',
        subtitle: '在这一页管理 SuperGrok、Grok Build (Cursor)、OpenCode 和免费 API：启用或停用、选择进入模型选择器的模型、刷新目录。',
        grok: 'Grok',
        supergrok: 'SuperGrok (xAI)',
        cursor: 'Grok Build (Cursor)',
        opencode: 'OpenCode',
        enabled: '启用',
        disabled: '已停用',
        showAll: '全选',
        hideAll: '全不选',
        selectMatched: '选中匹配',
        clearMatched: '取消匹配',
        hiddenNote: '取消勾选 = 从模型选择器隐藏；隐藏的模型仍列在这里，重新勾选即可恢复。',
        selected: '已选 {selected}/{total}',
        searchModels: '搜索模型…',
        matched: '匹配 {count}',
        noMatch: '没有匹配的模型。',
        refreshCatalog: '刷新目录',
        refreshing: '刷新中…',
        saving: '保存中…',
        saved: '已保存',
        cancel: '取消',
        signIn: '浏览器登录',
        grokSignIn: 'xAI 登录',
        refreshed: '已更新，共 {count} 个模型',
        keyFirst: '请先保存 Key。',
        signInFirst: '请先登录。',
        signOut: '退出登录',
        waiting: '等待浏览器授权…',
        openLogin: '打开登录页',
        notSignedIn: '未登录',
        signedIn: '已登录',
        notReady: '未就绪',
        expires: '有效至 {value}',
        usageLoading: '额度加载中…',
        free: '免费模型，按 IP 限流',
        subscriptions: '订阅',
        weeklyQuota: '周额度：{percent}%{reset}',
        resetsOn: ' · 重置 {date}',
        usedQuota: '已用 {used} / 上限 {limit}{period}',
        periodUntil: ' · 周期至 {date}',
        usageUnavailable: '额度不可用：{message}',
        freeApi: '免费 API',
        freeApiNote: 'API Key 保存在 DeepSeek Harness 的凭据里，不写入设置文件。',
        apiKey: 'API Key',
        saveKey: '保存 Key',
        keySaved: 'Key 已保存',
        addKey: '添加 Key',
        keyLabel: '备注（可选）',
        keysCount: '已保存 {count} 个 Key',
        keyConfigured: 'Key 已配置',
        keyMissing: '未配置 Key',
        noModels: '还没有模型；保存 Key 后点“刷新目录”。',
        emptySubs: '登录并刷新目录。',
        cursorNote: '点“浏览器登录”，在 Grok Build 页面授权。每登录一次添加一个 Cursor SDK 账号，可在下面切换当前账号；模型调用通过官方 @cursor/sdk，使用 Cursor included usage。',
        xaiNote: '用 xAI 登录码登录，模型请求通过官方 xAI 接口并扣 SuperGrok 周额度。',
        quotaWeeklyUsed: '周额度：已用 {percent}%（剩余 {remaining}%）',
        quotaLegacyPools: 'Grok / Composer：已用 {auto}%（剩余 {autoRemaining}%） · 其他模型：已用 {api}%（剩余 {apiRemaining}%）',
        quotaReset: '重置 {date}',
        addAccount: '添加账号',
        useAccount: '使用',
        removeAccount: '移除',
        currentAccount: '当前账号',
        accountExpired: '已过期',
        accountsCount: '已登录 {count} 个账号',
        unnamedAccount: '未命名账号',
        grokNote: '点“获取登录码”，打开 xAI 页面输入这个码即可登录。',
        grokCode: '在 xAI 页面输入代码：',
        loginFailed: '登录失败，请重试。',
        opencodeNote: 'OpenCode 的免费模型，请求直接发到 opencode.ai。本机的 OpenCode CLI 已登录时，会自动使用这份登录。',
        opencodeAccount: '正在使用本机 OpenCode CLI 的登录态',
        opencodeNoAccount: '未检测到本机登录态，使用匿名免费池（额度更小）',
        loading: '加载中…',
        error: '加载失败：{message}',
      },
      en: {
        nav: 'Subscriptions',
        title: 'Subscriptions',
        subtitle: 'Manage SuperGrok, Grok Build (Cursor), OpenCode and the free APIs on this page: enable a provider, choose which models appear in the picker, and refresh catalogs.',
        grok: 'Grok',
        supergrok: 'SuperGrok (xAI)',
        cursor: 'Grok Build (Cursor)',
        opencode: 'OpenCode',
        enabled: 'Enabled',
        disabled: 'Disabled',
        showAll: 'Select all',
        hideAll: 'Unselect all',
        selectMatched: 'Select matches',
        clearMatched: 'Clear matches',
        hiddenNote: 'Unchecking hides a model from the picker. Hidden models stay listed here; check them again to restore.',
        selected: 'Selected {selected}/{total}',
        searchModels: 'Search models…',
        matched: '{count} matched',
        noMatch: 'No matching models.',
        refreshCatalog: 'Refresh catalog',
        refreshing: 'Refreshing…',
        saving: 'Saving…',
        saved: 'Saved',
        cancel: 'Cancel',
        signIn: 'Browser sign-in',
        grokSignIn: 'xAI sign-in',
        refreshed: 'Models found: {count}',
        keyFirst: 'Save a key first.',
        signInFirst: 'Sign in first.',
        signOut: 'Sign out',
        waiting: 'Waiting for the browser…',
        openLogin: 'Open sign-in page',
        notSignedIn: 'Not signed in',
        signedIn: 'Signed in',
        notReady: 'Not ready',
        expires: 'Valid until {value}',
        usageLoading: 'Loading usage…',
        free: 'Free models, rate-limited per IP',
        subscriptions: 'Subscriptions',
        weeklyQuota: 'Weekly quota: {percent}%{reset}',
        resetsOn: ' · resets {date}',
        usedQuota: 'Used {used} / limit {limit}{period}',
        periodUntil: ' · through {date}',
        usageUnavailable: 'Usage unavailable: {message}',
        freeApi: 'Free API',
        freeApiNote: 'API keys are kept in DeepSeek Harness credentials, not in the settings file.',
        apiKey: 'API Key',
        saveKey: 'Save key',
        keySaved: 'Key saved',
        addKey: 'Add key',
        keyLabel: 'Label (optional)',
        keysCount: '{count} keys saved',
        keyConfigured: 'Key configured',
        keyMissing: 'No key',
        noModels: 'No models yet; save a key and refresh the catalog.',
        emptySubs: 'Sign in and refresh the catalog.',
        cursorNote: 'Click Browser sign-in and authorize on the Grok Build page. Each sign-in adds a Cursor SDK account that you can switch between below; requests use the official @cursor/sdk and Cursor included usage.',
        xaiNote: 'Sign in with the xAI device code; requests go through the official xAI endpoint and charge the SuperGrok weekly quota.',
        quotaWeeklyUsed: 'Weekly quota: {percent}% used ({remaining}% left)',
        quotaLegacyPools: 'Grok / Composer: {auto}% used ({autoRemaining}% left) · Other models: {api}% used ({apiRemaining}% left)',
        quotaReset: 'Resets {date}',
        addAccount: 'Add account',
        useAccount: 'Use',
        removeAccount: 'Remove',
        currentAccount: 'Current account',
        accountExpired: 'Expired',
        accountsCount: '{count} accounts signed in',
        unnamedAccount: 'Unnamed account',
        grokNote: 'Click Get sign-in code, then enter the code on the xAI page.',
        grokCode: 'Enter this code at the xAI page:',
        loginFailed: 'Sign-in failed. Try again.',
        opencodeNote: 'OpenCode free models; requests go straight to opencode.ai. If the OpenCode CLI is signed in on this computer, its login is used.',
        opencodeAccount: 'Using the local OpenCode CLI login',
        opencodeNoAccount: 'No local CLI login found; using the anonymous free pool (smaller quota)',
        loading: 'Loading…',
        error: 'Failed to load: {message}',
      },
    }

    const fill = (text, values) => Object.entries(values).reduce((next, [key, value]) => next.replace(`{${key}}`, String(value)), text)
    const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

    function unwrap(response) {
      if (response && response.ok === false) throw new Error(response.error?.message ?? response.message ?? 'request failed')
      return response && Object.prototype.hasOwnProperty.call(response, 'value') ? response.value : response
    }

    const PAGE_STYLE = [
      '.subs-lite button { cursor: pointer; }',
      '.subs-lite button:disabled { opacity: 0.4; cursor: default; }',
      '.subs-lite button:focus-visible, .subs-lite input:focus-visible, .subs-lite a:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }',
      '.subs-lite button.subs-lite-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); border-color: var(--dsw-alias-button-primary-hover); }',
    ].join('\n')

    const S = {
      card: { border: '0.5px solid var(--dsw-alias-settings-card-stroke)', borderRadius: 'var(--dsw-radius-xl)', padding: 16, marginBottom: 14, background: 'var(--dsw-alias-settings-card-fill)' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 8 },
      pageTitle: { fontSize: 16, lineHeight: '24px', fontWeight: 500, margin: '0 0 4px', color: 'var(--dsw-alias-label-primary)' },
      title: { fontSize: 14, lineHeight: '20px', fontWeight: 500, margin: 0, color: 'var(--dsw-alias-label-primary)' },
      status: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      section: { fontSize: 12, lineHeight: '18px', fontWeight: 500, margin: '18px 0 8px', color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '8px 0' },
      accounts: { border: '0.5px solid var(--dsw-alias-settings-card-stroke)', borderRadius: 8, padding: '6px 8px', margin: '8px 0', display: 'flex', flexDirection: 'column', gap: 6 },
      accountRow: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--dsw-alias-label-primary)' },
      quotaLine: { flexBasis: '100%', display: 'flex', flexWrap: 'wrap', gap: '2px 12px', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      quotaError: { flexBasis: '100%', fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
      button: { fontSize: 12, padding: '4px 10px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l3)', background: 'transparent', color: 'var(--dsw-alias-label-primary)' },
      primary: { fontSize: 12, padding: '5px 12px', borderRadius: 6, border: '1px solid var(--dsw-alias-button-primary-fill)', background: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-label-primary-foreground)' },
      models: { maxHeight: 220, overflow: 'auto', border: '0.5px solid var(--dsw-alias-settings-card-stroke)', borderRadius: 8, padding: 8, marginTop: 8 },
      modelRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 4px', fontSize: 12, color: 'var(--dsw-alias-label-primary)' },
      note: { fontSize: 12, lineHeight: '18px', margin: '6px 0', color: 'var(--dsw-alias-label-tertiary)' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, whiteSpace: 'pre-wrap', margin: '6px 0' },
      success: { color: 'var(--dsw-alias-state-success-primary)', fontSize: 12, marginLeft: 8 },
      field: { boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l3)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 12 },
      label: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-primary)' },
    }

    function Card({ title, enabled, onEnabled, status, children, t }) {
      return h('section', { style: S.card },
        h('div', { style: S.head },
          h('div', null,
            h('h3', { style: S.title }, title),
            status ? h('div', { style: S.status }, status) : null,
          ),
          h('label', { style: S.label },
            h('input', { type: 'checkbox', checked: enabled, onChange: (event) => onEnabled(event.target.checked) }),
            enabled ? t('enabled') : t('disabled'),
          ),
        ),
        children,
      )
    }

    function ModelList({ provider, models, draft, setDraft, t, emptyText }) {
      const [query, setQuery] = useState('')
      if (models.length === 0) return h('div', { style: S.note }, emptyText || t('noModels'))
      const hidden = new Set(draft.hidden[provider] ?? [])
      const isHidden = (model) => model.locked !== true && hidden.has(model.id)
      const toggle = (id) => {
        const next = new Set(hidden)
        if (next.has(id)) next.delete(id); else next.add(id)
        setDraft({ ...draft, hidden: { ...draft.hidden, [provider]: [...next] } })
      }
      const needle = query.trim().toLowerCase()
      const shown = needle
        ? models.filter((model) => `${model.id} ${model.name ?? ''}`.toLowerCase().includes(needle))
        : models
      const ordered = [...shown].sort((a, b) => Number(isHidden(a)) - Number(isHidden(b)))
      const selected = models.filter((model) => !isHidden(model)).length
      const selectAll = (show) => {
        const next = new Set(hidden)
        for (const model of shown) {
          if (show) next.delete(model.id)
          else if (model.locked !== true) next.add(model.id)
        }
        setDraft({ ...draft, hidden: { ...draft.hidden, [provider]: [...next] } })
      }
      return h('div', null,
        h('input', {
          type: 'search',
          value: query,
          placeholder: t('searchModels'),
          onChange: (event) => setQuery(event.target.value),
          style: { ...S.field, width: '100%', margin: '8px 0 4px' },
        }),
        h('div', { style: S.row },
          h('strong', { style: { fontSize: 12, color: 'var(--dsw-alias-label-primary)' } }, fill(t('selected'), { selected, total: models.length })),
          needle ? h('span', { style: S.status }, fill(t('matched'), { count: shown.length })) : null,
          h('button', { type: 'button', style: S.button, onClick: () => selectAll(true) }, needle ? t('selectMatched') : t('showAll')),
          h('button', { type: 'button', style: S.button, onClick: () => selectAll(false) }, needle ? t('clearMatched') : t('hideAll')),
        ),
        h('div', { style: S.note }, t('hiddenNote')),
        h('div', { style: S.models }, ordered.length === 0
          ? h('div', { style: S.note }, t('noMatch'))
          : ordered.map((model) => h('label', { key: model.id, style: S.modelRow },
              h('input', { type: 'checkbox', checked: !isHidden(model), disabled: model.locked === true, onChange: () => toggle(model.id) }),
              h('span', { title: String(model.id) }, String(model.name ?? model.id)),
            ))),
      )
    }

    function FreeApiCard({ provider, draft, setDraft, t, call, onSnapshot }) {
      const [key, setKey] = useState('')
      const [label, setLabel] = useState('')
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const [error, setError] = useState(null)
      const enabled = draft.providers[provider.id] !== false
      const accounts = provider.accounts ?? []
      const models = (provider.models ?? []).map((model) => typeof model === 'string' ? { id: model, name: model } : { id: model.id, name: model.name ?? model.id })
      const addKey = async () => {
        setBusy(true); setError(null); setMessage('')
        try {
          const next = await call(CHANNEL, 'freeapi.key.add', { provider: provider.id, key, label })
          onSnapshot(next); setKey(''); setLabel(''); setMessage(t('keySaved'))
        } catch (err) { setError(err.message) } finally { setBusy(false) }
      }
      const selectKey = async (id) => {
        setBusy(true); setError(null); setMessage('')
        try { onSnapshot(await call(CHANNEL, 'freeapi.key.select', { provider: provider.id, id })) }
        catch (err) { setError(err.message) } finally { setBusy(false) }
      }
      const removeKey = async (id) => {
        setBusy(true); setError(null); setMessage('')
        try { onSnapshot(await call(CHANNEL, 'freeapi.key.remove', { provider: provider.id, id })) }
        catch (err) { setError(err.message) } finally { setBusy(false) }
      }
      const refresh = async () => {
        setBusy(true); setError(null); setMessage('')
        try {
          const next = await call(CHANNEL, 'freeapi.refresh', { provider: provider.id })
          onSnapshot(next)
          const fresh = (next.free ?? []).find((item) => item.id === provider.id)
          const count = (fresh?.models ?? []).length
          setMessage(count === 0 && !fresh?.configured ? t('keyFirst') : fill(t('refreshed'), { count }))
        }
        catch (err) { setError(err.message) } finally { setBusy(false) }
      }
      return h(Card, {
        title: provider.name,
        enabled,
        onEnabled: (value) => setDraft({ ...draft, providers: { ...draft.providers, [provider.id]: value } }),
        t,
        status: accounts.length > 1 ? fill(t('keysCount'), { count: accounts.length }) : provider.configured ? t('keyConfigured') : t('keyMissing'),
      },
        accounts.length > 0
          ? h('div', { style: S.accounts },
              accounts.map((account) => h('div', { key: account.id, style: S.accountRow },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 180px', minWidth: 0 } },
                  h('strong', { style: { fontSize: 12, fontWeight: 500, overflowWrap: 'anywhere' } }, account.label),
                  h('span', { style: S.status }, [account.masked, account.active ? t('currentAccount') : ''].filter(Boolean).join(' · ')),
                ),
                !account.active ? h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => selectKey(account.id) }, t('useAccount')) : null,
                h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => removeKey(account.id) }, t('removeAccount')),
              ))
            )
          : null,
        h('div', { style: S.row },
          h('input', {
            type: 'password',
            value: key,
            placeholder: t('apiKey'),
            onChange: (event) => setKey(event.target.value),
            style: { ...S.field, flex: '1 1 180px', minWidth: 160 },
          }),
          h('input', {
            type: 'text',
            value: label,
            placeholder: t('keyLabel'),
            onChange: (event) => setLabel(event.target.value),
            style: { ...S.field, flex: '1 1 100px', minWidth: 100 },
          }),
          h('button', { type: 'button', className: 'subs-lite-primary', style: S.primary, disabled: busy || key.trim() === '', onClick: addKey }, t('addKey')),
          h('button', { type: 'button', style: S.button, disabled: busy, onClick: refresh }, busy ? t('refreshing') : t('refreshCatalog')),
          message ? h('span', { style: S.success }, message) : null,
        ),
        error ? h('div', { style: S.error }, error) : null,
        provider.error ? h('div', { style: S.error }, provider.error) : null,
        h(ModelList, { provider: provider.id, models, draft, setDraft, t, emptyText: t('noModels') }),
      )
    }

    function Section({ rpc, t, subscribeLocale }) {
      const [state, setState] = useState(null)
      const [draft, setDraft] = useState(null)
      const [error, setError] = useState(null)
      const [saveState, setSaveState] = useState(null)
      const [saveError, setSaveError] = useState(null)
      const [catalogError, setCatalogError] = useState({})
      const [busy, setBusy] = useState({})
      const [refreshed, setRefreshed] = useState({})
      const [cursor, setCursor] = useState({ account: undefined, flow: undefined, models: [], usage: undefined, error: null, busy: false })
      const [xai, setXai] = useState({ status: undefined, flow: undefined, quota: undefined, models: [], busy: false, error: null })
      const [, setLocaleTick] = useState(0)
      const latest = useRef({})
      latest.current = { state, draft }

      useEffect(() => {
        if (typeof subscribeLocale !== 'function') return undefined
        try {
          const dispose = subscribeLocale(() => setLocaleTick((n) => n + 1))
          return typeof dispose === 'function' ? dispose : undefined
        } catch {
          return undefined
        }
      }, [subscribeLocale])

      const call = useCallback((channel, endpoint, payload = {}) => rpc.call(channel, endpoint, payload).then(unwrap), [rpc])
      latest.current.call = call

      const applySnapshot = useCallback((next) => {
        setState(next)
      }, [])

      const load = useCallback(async (force) => {
        setError(null)
        try {
          const next = await call(CHANNEL, 'state', {})
          setState(next)
          setDraft((current) => {
            const baseline = latest.current.state?.settings
            if (current && baseline && !same(current, baseline)) return current
            return next.settings
          })
          if (!force) return
          setBusy({ opencode: true, cursor: true })
          try {
            const loaded = await Promise.all(['opencode', 'cursor'].map((provider) => call(CHANNEL, 'refresh', { provider }).then(
              (value) => ({ provider, value }),
              (err) => ({ provider, error: err.message }),
            )))
            const failures = {}
            let snapshot = next
            for (const entry of loaded) {
              if (entry.error) failures[entry.provider] = entry.error
              else if (entry.value?.settings) snapshot = entry.value
            }
            setCatalogError(failures)
            setState(snapshot)
            setDraft((current) => {
              if (current && !same(current, next.settings)) return current
              return snapshot.settings ?? current
            })
          } finally {
            setBusy({ opencode: false, cursor: false })
          }
        } catch (err) {
          setError(err.message)
        }
      }, [call])

      useEffect(() => { load(true) }, [load])

      useEffect(() => {
        if (!state || !draft || same(draft, state.settings)) return undefined
        setSaveState('saving')
        setSaveError(null)
        let alive = true
        const timer = window.setTimeout(async () => {
          try {
            const next = await call(CHANNEL, 'settings.set', { settings: draft })
            if (!alive) return
            setState(next)
            setDraft((current) => current && !same(current, draft) ? current : next.settings)
            setSaveState('saved')
          } catch (err) {
            if (!alive) return
            setSaveState('error')
            setSaveError(err.message)
          }
        }, 600)
        return () => {
          alive = false
          window.clearTimeout(timer)
        }
      }, [draft, state, call])

      useEffect(() => () => {
        const current = latest.current
        if (!current.state || !current.draft || same(current.draft, current.state.settings)) return
        current.call(CHANNEL, 'settings.set', { settings: current.draft }).catch(() => {})
      }, [])

      const setProvider = (name, enabled) => setDraft((current) => current && ({ ...current, providers: { ...current.providers, [name]: enabled } }))
      const refresh = useCallback(async (provider) => {
        setBusy((value) => ({ ...value, [provider]: true }))
        setCatalogError((value) => ({ ...value, [provider]: null }))
        setRefreshed((value) => ({ ...value, [provider]: undefined }))
        try {
          const next = await call(CHANNEL, 'refresh', { provider })
          applySnapshot(next)
          setRefreshed((value) => ({ ...value, [provider]: fill(t('refreshed'), { count: (next.models?.[provider] ?? []).length }) }))
        } catch (err) {
          setCatalogError((value) => ({ ...value, [provider]: err.message }))
        } finally {
          setBusy((value) => ({ ...value, [provider]: false }))
        }
      }, [call, applySnapshot, t])

      const loadCursor = useCallback(async (force = false) => {
        setCursor((c) => ({ ...c, busy: true, error: null }))
        try {
          const account = await call(CURSOR, 'status', {})
          let models = []
          if (account?.authenticated) {
            const modelData = await call(CURSOR, 'models', force ? { force: true } : {}).catch(() => undefined)
            if (Array.isArray(modelData?.models)) models = modelData.models
          }
          let usage
          if ((account?.accounts?.length ?? 0) > 0) {
            usage = await call(CURSOR, 'usage', force ? { force: true } : {}).catch((err) => ({ accounts: [], error: err.message }))
          }
          setCursor((c) => ({ ...c, account, models, usage, busy: false }))
          return { authenticated: Boolean(account?.authenticated), count: models.length }
        } catch (err) {
          setCursor((c) => ({ ...c, busy: false, error: err.message }))
        }
      }, [call])

      useEffect(() => { loadCursor(false) }, []) // eslint-disable-line react-hooks/exhaustive-deps

      const loadXai = useCallback(async (force = false) => {
        setXai((value) => ({ ...value, busy: true, error: null }))
        try {
          const status = await call(XAI, 'status', {})
          let quota
          let models = []
          if (status?.connected) {
            quota = await call(XAI, 'quota', force ? { force: true } : {}).catch((err) => ({ available: false, error: err.message }))
            const modelData = await call(XAI, 'models', {}).catch(() => undefined)
            if (Array.isArray(modelData?.models)) models = modelData.models
          }
          setXai((value) => ({ ...value, status, quota, models, busy: false, error: null }))
          return { connected: Boolean(status?.connected), count: models.length }
        } catch (err) {
          setXai((value) => ({ ...value, busy: false, error: err.message }))
        }
      }, [call])
      useEffect(() => { loadXai(false) }, [loadXai])

      useEffect(() => {
        if (xai.flow?.status !== 'pending') return undefined
        const timer = window.setInterval(async () => {
          try {
            const status = await call(XAI, 'status', {})
            if (status?.connected) {
              window.clearInterval(timer)
              setXai((value) => ({ ...value, status, flow: undefined, error: null }))
              await loadXai(true)
            } else if (status?.login?.status === 'failed') {
              window.clearInterval(timer)
              setXai((value) => ({ ...value, status, flow: { status: 'failed', error: status.login.error } }))
            }
          } catch (err) {
            setXai((value) => ({ ...value, error: err.message }))
          }
        }, 1500)
        return () => window.clearInterval(timer)
      }, [xai.flow?.status, call, loadXai])

      const startXaiLogin = async () => {
        setXai((value) => ({ ...value, busy: true, error: null }))
        try {
          const flow = await call(XAI, 'login/start', {})
          setXai((value) => ({ ...value, flow, busy: false }))
        } catch (err) {
          setXai((value) => ({ ...value, busy: false, error: err.message }))
        }
      }
      const cancelXaiLogin = async () => {
        await call(XAI, 'login/cancel', {}).catch(() => {})
        setXai((value) => ({ ...value, flow: undefined }))
      }
      const logoutXai = async () => {
        setXai((value) => ({ ...value, busy: true, error: null }))
        try {
          await call(XAI, 'logout', {})
          setXai((value) => ({ ...value, flow: undefined }))
          await loadXai(true)
        } catch (err) {
          setXai((value) => ({ ...value, busy: false, error: err.message }))
        }
      }
      const refreshXai = async () => {
        setRefreshed((value) => ({ ...value, xai: undefined }))
        const result = await loadXai(true)
        if (result) {
          setRefreshed((value) => ({ ...value, xai: result.connected ? fill(t('refreshed'), { count: result.count }) : t('signInFirst') }))
        }
      }

      const refreshCursor = async () => {
        setRefreshed((value) => ({ ...value, cursor: undefined }))
        const result = await loadCursor(true)
        if (result) setRefreshed((value) => ({ ...value, cursor: result.authenticated ? fill(t('refreshed'), { count: result.count }) : t('signInFirst') }))
      }

      const selectOpencodeAccount = async (id) => {
        setBusy((value) => ({ ...value, opencode: true }))
        setCatalogError((value) => ({ ...value, opencode: null }))
        try { applySnapshot(await call(CHANNEL, 'opencode.account.select', { id })) }
        catch (err) { setCatalogError((value) => ({ ...value, opencode: err.message })) }
        finally { setBusy((value) => ({ ...value, opencode: false })) }
      }

      const startLogin = async () => {
        try {
          const flow = await call(CURSOR, 'login/start', { openExternal: true })
          setCursor((c) => ({ ...c, flow, error: null }))
        } catch (err) {
          setCursor((c) => ({ ...c, error: err.message }))
        }
      }
      const cancelLogin = async () => {
        if (cursor.flow?.id === undefined) return
        await call(CURSOR, 'login/cancel', { id: cursor.flow.id }).catch(() => {})
        setCursor((c) => ({ ...c, flow: undefined }))
      }
      const selectAccount = async (id) => {
        setCursor((c) => ({ ...c, busy: true, error: null }))
        try {
          await call(CURSOR, 'account/select', { id })
          await loadCursor(true)
        } catch (err) {
          setCursor((c) => ({ ...c, busy: false, error: err.message }))
        }
      }
      const removeAccount = async (id) => {
        setCursor((c) => ({ ...c, busy: true, error: null }))
        try {
          await call(CURSOR, 'account/remove', { id })
          await loadCursor(true)
        } catch (err) {
          setCursor((c) => ({ ...c, busy: false, error: err.message }))
        }
      }
      useEffect(() => {
        const flow = cursor.flow
        if (flow?.id === undefined || ['authenticated', 'failed', 'cancelled'].includes(flow.phase)) return undefined
        const timer = window.setInterval(async () => {
          try {
            const next = await call(CURSOR, 'login/status', { id: flow.id })
            setCursor((c) => ({ ...c, flow: next }))
            if (next.phase === 'authenticated') {
              window.clearInterval(timer)
              await loadCursor(true)
            }
          } catch (err) {
            setCursor((c) => ({ ...c, error: err.message }))
          }
        }, 1500)
        return () => window.clearInterval(timer)
      }, [cursor.flow?.id, cursor.flow?.phase, call, loadCursor])

      if (error && !state) return h('div', { style: S.error }, fill(t('error'), { message: error }))
      if (!state || !draft) return h('div', { style: S.note }, t('loading'))

      const providerModels = (name) => {
        if (name === 'cursor') {
          return cursor.models.map((model) => ({
            id: model.id,
            name: model.name ?? model.id,
            ...(model.locked === true ? { locked: true } : {}),
          }))
        }
        if (name === 'xai') {
          return xai.models.map((model) => ({ id: model.id, name: model.name ?? model.id }))
        }
        return (state.models?.[name] ?? []).map((id) => ({ id, name: id }))
      }
      const cursorLoginFailed = cursor.flow?.phase === 'failed' || (cursor.flow?.phase === 'cancelled' && cursor.flow?.error)
      const quotaByAccount = new Map((cursor.usage?.accounts ?? []).map((quota) => [quota.id, quota]))
      const opencodeAccounts = state.status.opencode.accounts ?? []
      const opencodeStatus = opencodeAccounts.length > 0
        ? fill(t('accountsCount'), { count: opencodeAccounts.length })
        : state.status.opencode.account === true
          ? t('opencodeAccount')
          : state.status.opencode.account === false
            ? t('opencodeNoAccount')
            : t('notReady')
      const saveLine = saveState === 'saving'
        ? t('saving')
        : saveState === 'saved'
          ? t('saved')
          : saveState === 'error'
            ? (saveError || t('loginFailed'))
            : ''
      const percent = (value) => Number.isFinite(value) ? `${Math.round(value * 10) / 10}%` : '—'
      const remaining = (value) => Number.isFinite(value) ? percent(Math.max(0, 100 - value)) : '—'

      return h('div', { className: 'subs-lite', style: { padding: '4px 0 24px' } },
        h('style', null, PAGE_STYLE),
        h('h2', { style: S.pageTitle }, t('title')),
        h('p', { style: S.note }, t('subtitle')),
        h('div', { role: 'status', style: saveState === 'error' ? S.error : S.note }, saveLine),
        h('h3', { style: S.section }, t('subscriptions')),
        h(Card, { title: t('supergrok'), enabled: draft.providers.xai, onEnabled: (value) => setProvider('xai', value), t, status: xai.status?.connected ? t('signedIn') : t('notSignedIn') },
          h('div', { style: S.note }, t('xaiNote')),
          h('div', { style: S.row },
            xai.status?.connected
              ? h('button', { type: 'button', style: S.button, disabled: xai.busy, onClick: logoutXai }, t('signOut'))
              : h('button', { type: 'button', className: 'subs-lite-primary', style: S.primary, disabled: xai.busy, onClick: startXaiLogin }, t('grokSignIn')),
            h('button', { type: 'button', style: S.button, disabled: xai.busy, onClick: refreshXai }, xai.busy ? t('refreshing') : t('refreshCatalog')),
            refreshed.xai ? h('span', { role: 'status', style: S.success }, refreshed.xai) : null,
          ),
          xai.flow?.status === 'pending'
            ? h('div', { style: S.row },
                h('span', { style: S.note }, t('grokCode')),
                h('code', { style: { fontSize: 14, letterSpacing: 1, color: 'var(--dsw-alias-label-primary)' } }, xai.flow.userCode),
                xai.flow.url ? h('a', { href: xai.flow.url, target: '_blank', rel: 'noreferrer', style: S.button }, t('openLogin')) : null,
                h('button', { type: 'button', style: S.button, onClick: cancelXaiLogin }, t('cancel')),
              )
            : xai.flow?.status === 'failed'
              ? h('div', { style: S.error }, xai.flow.error || t('loginFailed'))
              : null,
          xai.status?.connected && xai.quota
            ? (xai.quota.available
                ? h('div', { style: S.quotaLine },
                    h('span', null, fill(t('quotaWeeklyUsed'), { percent: percent(xai.quota.weeklyPercent), remaining: percent(Math.max(0, 100 - xai.quota.weeklyPercent)) })),
                    Number.isFinite(xai.quota.periodEnd) ? h('span', null, fill(t('quotaReset'), { date: new Date(xai.quota.periodEnd).toLocaleDateString() })) : null,
                  )
                : h('div', { style: S.quotaError }, fill(t('usageUnavailable'), { message: xai.quota.error || 'unknown' })))
            : xai.status?.connected && xai.busy ? h('div', { style: S.note }, t('usageLoading')) : null,
          xai.error ? h('div', { style: S.error }, xai.error) : null,
          h(ModelList, { provider: 'xai', models: providerModels('xai'), draft, setDraft, t, emptyText: t('emptySubs') }),
        ),
        h(Card, { title: t('cursor'), enabled: draft.providers.cursor, onEnabled: (value) => setProvider('cursor', value), t, status: cursor.account?.authenticated ? fill(t('accountsCount'), { count: cursor.account.accounts?.length ?? 0 }) : t('notSignedIn') },
          h('div', { style: S.note }, t('cursorNote')),
          h('div', { style: S.row },
            h('button', { type: 'button', className: 'subs-lite-primary', style: S.primary, onClick: startLogin }, cursor.account?.accounts?.length ? t('addAccount') : t('signIn')),
            h('button', { type: 'button', style: S.button, disabled: cursor.busy || busy.cursor, onClick: refreshCursor }, (cursor.busy || busy.cursor) ? t('refreshing') : t('refreshCatalog')),
            refreshed.cursor ? h('span', { role: 'status', style: S.success }, refreshed.cursor) : null,
          ),
          (cursor.account?.accounts ?? []).length > 0
            ? h('div', { style: S.accounts },
                cursor.account.accounts.map((account) => {
                  const quota = quotaByAccount.get(account.id)
                  return h('div', { key: account.id, style: S.accountRow },
                    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 180px', minWidth: 0 } },
                      h('strong', { style: { fontSize: 12, fontWeight: 500, overflowWrap: 'anywhere' } }, account.email || t('unnamedAccount')),
                      h('span', { style: S.status }, [account.active ? t('currentAccount') : '', account.expired ? t('accountExpired') : ''].filter(Boolean).join(' · ')),
                    ),
                    account.expiresAt && !account.expired ? h('span', { style: S.status }, fill(t('expires'), { value: new Date(account.expiresAt).toLocaleString() })) : null,
                    !account.active && !account.expired ? h('button', { type: 'button', style: S.button, disabled: cursor.busy, onClick: () => selectAccount(account.id) }, t('useAccount')) : null,
                    h('button', { type: 'button', style: S.button, disabled: cursor.busy, onClick: () => removeAccount(account.id) }, t('signOut')),
                    quota?.available
                      ? h('div', { style: S.quotaLine, title: quota.displayMessage || undefined },
                          quota.kind === 'shared-weekly' || quota.kind === 'supergrok'
                            ? h('span', null, fill(t('quotaWeeklyUsed'), { percent: percent(quota.totalPercentUsed), remaining: remaining(quota.totalPercentUsed) }))
                            : h('span', null, fill(t('quotaLegacyPools'), { auto: percent(quota.autoPercentUsed), autoRemaining: remaining(quota.autoPercentUsed), api: percent(quota.apiPercentUsed), apiRemaining: remaining(quota.apiPercentUsed) })),
                          Number.isFinite(quota.billingCycleEnd) ? h('span', null, fill(t('quotaReset'), { date: new Date(quota.billingCycleEnd).toLocaleDateString() })) : null,
                        )
                      : quota?.available === false
                        ? h('div', { style: S.quotaError }, fill(t('usageUnavailable'), { message: quota.error || 'unknown' }))
                        : null,
                  )
                })
              )
            : null,
          (cursor.account?.accounts?.length ?? 0) > 0 && cursor.usage === undefined && cursor.busy
            ? h('div', { style: S.note }, t('usageLoading'))
            : null,
          cursor.usage?.error ? h('div', { style: S.error }, fill(t('usageUnavailable'), { message: cursor.usage.error })) : null,
          cursor.flow && ['starting', 'waiting_browser', 'waiting_input'].includes(cursor.flow.phase)
            ? h('div', { style: S.row },
                h('span', { style: S.note }, t('waiting')),
                cursor.flow.authUrl ? h('a', { href: cursor.flow.authUrl, target: '_blank', rel: 'noreferrer', style: S.button }, t('openLogin')) : null,
                h('button', { type: 'button', style: S.button, onClick: cancelLogin }, t('cancel')),
              )
            : null,
          cursorLoginFailed ? h('div', { style: S.error }, cursor.flow.error || t('loginFailed')) : null,
          cursor.error ? h('div', { style: S.error }, cursor.error) : null,
          catalogError.cursor ? h('div', { style: S.error }, catalogError.cursor) : null,
          h(ModelList, { provider: 'cursor', models: providerModels('cursor'), draft, setDraft, t, emptyText: t('emptySubs') }),
        ),
        h(Card, { title: t('opencode'), enabled: draft.providers.opencode, onEnabled: (value) => setProvider('opencode', value), t, status: opencodeStatus },
          h('div', { style: S.note }, t('opencodeNote')),
          h('div', { style: S.row },
            h('button', { type: 'button', style: S.button, disabled: busy.opencode, onClick: () => refresh('opencode') }, busy.opencode ? t('refreshing') : t('refreshCatalog')),
            refreshed.opencode ? h('span', { role: 'status', style: S.success }, refreshed.opencode) : null,
            h('span', { style: S.status }, t('free')),
          ),
          opencodeAccounts.length > 0
            ? h('div', { style: S.accounts },
                opencodeAccounts.map((account) => h('div', { key: account.id, style: S.accountRow },
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 180px', minWidth: 0 } },
                    h('strong', { style: { fontSize: 12, fontWeight: 500, overflowWrap: 'anywhere' } }, account.label || t('unnamedAccount')),
                    account.active ? h('span', { style: S.status }, t('currentAccount')) : null,
                  ),
                  !account.active ? h('button', { type: 'button', style: S.button, disabled: busy.opencode, onClick: () => selectOpencodeAccount(account.id) }, t('useAccount')) : null,
                ))
              )
            : null,
          state.status.opencode.error ? h('div', { style: S.error }, state.status.opencode.error) : null,
          catalogError.opencode ? h('div', { style: S.error }, catalogError.opencode) : null,
          h(ModelList, { provider: 'opencode', models: providerModels('opencode'), draft, setDraft, t, emptyText: t('emptySubs') }),
        ),
        h('h3', { style: S.section }, t('freeApi')),
        h('p', { style: S.note }, t('freeApiNote')),
        (state.free ?? []).map((provider) => h(FreeApiCard, { key: provider.id, provider, draft, setDraft, t, call, onSnapshot: applySnapshot })),
      )
    }

    return {
      inject,
      apply(ctx) {
        const connection = ctx.get('connection')
        ctx.effect(() => ctx.locale.register('subscriptionsLite', { zh: dict.zh, en: dict.en }), 'subscriptions-lite: locale')
        const t = (key) => ctx.locale.bind('subscriptionsLite')(key)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'subscriptions-lite',
          order: 19,
          locale: 'subscriptionsLite',
          label: () => t('nav'),
          inject: () => ({
            rpc: connection.rpc,
            t,
            subscribeLocale: (listener) => ctx.on('locale/change', listener),
          }),
        }, Section))
      },
    }
  },
})
