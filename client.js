/**
 * Client half of dsh-ask: "ask another conversation".
 *
 * Two slot entries share one module-level store:
 *   - conversation.session.header.utilities : small "提问" button in the header
 *   - shell.overlay                         : floating 💬 button + the drawer
 *
 * No JSX, no external CSS file, no dependencies beyond `react`. Every request
 * goes to the same-origin host routes under /dsh-ask/.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ask',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PATHS = {
      list: '/dsh-ask/list',
      newSession: '/dsh-ask/new-session',
      ask: '/dsh-ask/ask',
    }
    const TIMEOUT_OPTIONS = [30, 60, 120, 300]
    const STYLE_ID = 'dsh-ask-style'

    // Theme colors: prefer the DSH tokens; when a token is absent fall back to
    // our own light/dark pairs (see the CSS block below, keyed on
    // prefers-color-scheme) so the panel never turns into white-on-white.
    const C = {
      bg1: 'var(--dsw-alias-bg-layer-1, var(--dsh-ask-bg, #ffffff))',
      bg2: 'var(--dsw-alias-bg-layer-2, var(--dsh-ask-bg-2, rgba(127,127,127,.10)))',
      fg: 'var(--dsw-alias-label-primary, var(--dsh-ask-fg, #1f2328))',
      fg2: 'var(--dsw-alias-label-secondary, var(--dsh-ask-fg-2, #6b7280))',
      border: 'var(--dsw-alias-border-l1, var(--dsh-ask-border, rgba(15,23,42,.14)))',
      error: 'var(--dsw-alias-state-error-primary, var(--dsh-ask-error, #c03a2b))',
      mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    }

    // ---------------------------------------------------------------------
    // Small helpers
    // ---------------------------------------------------------------------

    function isChinese() {
      try {
        return String((typeof navigator !== 'undefined' && navigator.language) || '')
          .toLowerCase()
          .startsWith('zh')
      } catch (error) {
        return false
      }
    }

    /** Same-origin URL built from the document base, with optional query. */
    function apiUrl(path, query) {
      const base = (typeof document !== 'undefined' && document.baseURI) ? document.baseURI : 'http://localhost/'
      const url = new URL(path, base)
      if (query) {
        Object.keys(query).forEach(key => {
          const value = query[key]
          if (value === undefined || value === null || value === '') return
          url.searchParams.set(key, String(value))
        })
      }
      return url.toString()
    }

    /**
     * Read a JSON body without ever throwing: a non-JSON error page, an empty
     * body or an aborted read all become null and are handled by the caller.
     */
    async function readJson(response) {
      let raw = ''
      try {
        raw = await response.text()
      } catch (error) {
        return null
      }
      if (!raw || !raw.trim()) return null
      try {
        return JSON.parse(raw)
      } catch (error) {
        return null
      }
    }

    function wait(ms) {
      return new Promise(resolve => window.setTimeout(resolve, Math.max(0, ms)))
    }

    function formatElapsed(seconds) {
      const total = Math.max(0, Math.floor(Number(seconds) || 0))
      const mm = Math.floor(total / 60)
      const ss = total % 60
      return (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss
    }

    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head || document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = [
        // Fallback palette only used when the --dsw-alias-* tokens are missing.
        '.dsh-ask-scope,.dsh-ask-fab,.dsh-ask-header-btn{',
        '--dsh-ask-bg:#ffffff;--dsh-ask-bg-2:#f3f4f6;--dsh-ask-fg:#1f2328;--dsh-ask-fg-2:#6b7280;',
        '--dsh-ask-border:rgba(15,23,42,.14);--dsh-ask-error:#c03a2b;--dsh-ask-hover:rgba(15,23,42,.06)}',
        '@media (prefers-color-scheme: dark){',
        '.dsh-ask-scope,.dsh-ask-fab,.dsh-ask-header-btn{',
        '--dsh-ask-bg:#1c1d21;--dsh-ask-bg-2:#26282d;--dsh-ask-fg:#e7e8ea;--dsh-ask-fg-2:#9ca3af;',
        '--dsh-ask-border:rgba(255,255,255,.16);--dsh-ask-error:#f07167;--dsh-ask-hover:rgba(255,255,255,.07)}}',

        // Header entry
        '.dsh-ask-header-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;border:0;border-radius:7px;background:transparent;',
        'color:var(--dsw-alias-label-secondary,var(--dsh-ask-fg-2));font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;',
        'transition:background .12s ease,color .12s ease}',
        '.dsh-ask-header-btn svg{width:15px;height:15px;flex:none}',
        '.dsh-ask-header-btn:hover{background:var(--dsh-ask-hover);',
        'background:color-mix(in srgb,var(--dsw-alias-label-primary,var(--dsh-ask-fg)) 8%,transparent);color:var(--dsw-alias-label-primary,var(--dsh-ask-fg))}',
        '.dsh-ask-header-btn:focus-visible{outline:2px solid var(--dsw-alias-label-primary,var(--dsh-ask-fg));outline-offset:2px}',

        // Floating button
        '.dsh-ask-fab{position:fixed;right:20px;bottom:20px;z-index:1100;display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;padding:0;',
        'border-radius:999px;border:1px solid var(--dsw-alias-border-l1,var(--dsh-ask-border));background:var(--dsw-alias-bg-layer-1,var(--dsh-ask-bg));',
        'color:var(--dsw-alias-label-primary,var(--dsh-ask-fg));font-size:20px;line-height:1;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.18);',
        'transition:transform .12s ease,box-shadow .12s ease}',
        '.dsh-ask-fab:hover{transform:translateY(-2px);box-shadow:0 10px 26px rgba(0,0,0,.24)}',
        '.dsh-ask-fab:active{transform:translateY(0)}',
        '.dsh-ask-fab:focus-visible{outline:2px solid var(--dsw-alias-label-primary,var(--dsh-ask-fg));outline-offset:2px}',

        // Buttons
        '.dsh-ask-close{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:8px;background:transparent;',
        'color:var(--dsw-alias-label-secondary,var(--dsh-ask-fg-2));font:inherit;font-size:20px;line-height:1;cursor:pointer;flex:none}',
        '.dsh-ask-close:hover{background:var(--dsh-ask-hover);',
        'background:color-mix(in srgb,var(--dsw-alias-label-primary,var(--dsh-ask-fg)) 9%,transparent);color:var(--dsw-alias-label-primary,var(--dsh-ask-fg))}',
        '.dsh-ask-close:focus-visible{outline:2px solid var(--dsw-alias-label-primary,var(--dsh-ask-fg));outline-offset:2px}',
        '.dsh-ask-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:0 12px;border-radius:8px;box-sizing:border-box;',
        'border:1px solid var(--dsw-alias-border-l1,var(--dsh-ask-border));background:transparent;color:var(--dsw-alias-label-primary,var(--dsh-ask-fg));',
        'font:inherit;font-size:13px;line-height:1.2;cursor:pointer;white-space:nowrap;transition:background .12s ease,opacity .12s ease}',
        '.dsh-ask-btn:hover:not(:disabled){background:var(--dsh-ask-hover);',
        'background:color-mix(in srgb,var(--dsw-alias-label-primary,var(--dsh-ask-fg)) 8%,transparent)}',
        '.dsh-ask-primary{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;padding:0 18px;border-radius:8px;box-sizing:border-box;',
        'border:1px solid var(--dsw-alias-label-primary,var(--dsh-ask-fg));background:var(--dsw-alias-label-primary,var(--dsh-ask-fg));',
        'color:var(--dsw-alias-bg-layer-1,var(--dsh-ask-bg));font:inherit;font-size:13px;font-weight:600;line-height:1.2;cursor:pointer;white-space:nowrap;',
        'transition:opacity .12s ease,filter .12s ease}',
        '.dsh-ask-primary:hover:not(:disabled){filter:brightness(1.08)}',
        '.dsh-ask-ghost{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:26px;padding:0 8px;border:0;border-radius:7px;background:transparent;',
        'color:var(--dsw-alias-label-secondary,var(--dsh-ask-fg-2));font:inherit;font-size:12px;line-height:1;cursor:pointer;white-space:nowrap;',
        'transition:background .12s ease,color .12s ease}',
        '.dsh-ask-ghost:hover:not(:disabled){background:var(--dsh-ask-hover);',
        'background:color-mix(in srgb,var(--dsw-alias-label-primary,var(--dsh-ask-fg)) 8%,transparent);color:var(--dsw-alias-label-primary,var(--dsh-ask-fg))}',
        '.dsh-ask-btn:focus-visible,.dsh-ask-primary:focus-visible,.dsh-ask-ghost:focus-visible{outline:2px solid var(--dsw-alias-label-primary,var(--dsh-ask-fg));outline-offset:2px}',
        '.dsh-ask-btn:disabled,.dsh-ask-primary:disabled,.dsh-ask-ghost:disabled{opacity:.5;cursor:not-allowed}',

        // Fields
        '.dsh-ask-field{width:100%;box-sizing:border-box;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,var(--dsh-ask-border));',
        'background:var(--dsw-alias-bg-layer-1,var(--dsh-ask-bg));color:var(--dsw-alias-label-primary,var(--dsh-ask-fg));font:inherit;font-size:13px;line-height:1.5;',
        'padding:8px 10px;outline:none}',
        '.dsh-ask-field::placeholder{color:var(--dsw-alias-label-secondary,var(--dsh-ask-fg-2));opacity:.85}',
        '.dsh-ask-field:focus{border-color:var(--dsw-alias-label-primary,var(--dsh-ask-fg));box-shadow:0 0 0 2px var(--dsh-ask-hover);',
        'box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-label-primary,var(--dsh-ask-fg)) 18%,transparent)}',
        '.dsh-ask-field:disabled{opacity:.6;cursor:not-allowed}',
        'textarea.dsh-ask-field{display:block;resize:vertical;min-height:88px;max-height:38vh}',
        'select.dsh-ask-field{height:34px;padding:0 8px;cursor:pointer}',
        'select.dsh-ask-field:disabled{cursor:not-allowed}',
        'select.dsh-ask-field option,select.dsh-ask-field optgroup{background:var(--dsw-alias-bg-layer-1,var(--dsh-ask-bg));color:var(--dsw-alias-label-primary,var(--dsh-ask-fg))}',

        // Misc
        '.dsh-ask-scroll{scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l1,var(--dsh-ask-border)) transparent}',
        '.dsh-ask-spin{width:13px;height:13px;margin-top:4px;border-radius:50%;border:2px solid var(--dsw-alias-border-l1,var(--dsh-ask-border));',
        'border-top-color:var(--dsw-alias-label-primary,var(--dsh-ask-fg));animation:dsh-ask-rotate .8s linear infinite;flex:none}',
        '@keyframes dsh-ask-rotate{to{transform:rotate(360deg)}}',
        '@media (prefers-reduced-motion: reduce){.dsh-ask-spin{animation:none}.dsh-ask-fab{transition:none}}',
      ].join('')
      document.head.appendChild(style)
    }

    // ---------------------------------------------------------------------
    // Shared open state (module-level store, React 18 useSyncExternalStore)
    // ---------------------------------------------------------------------

    const store = {
      state: { open: false, currentSessionId: '', seq: 0 },
      listeners: new Set(),
    }

    function subscribe(fn) {
      store.listeners.add(fn)
      return () => { store.listeners.delete(fn) }
    }

    function getSnapshot() {
      return store.state
    }

    function setStoreState(patch) {
      store.state = Object.assign({}, store.state, patch)
      const listeners = Array.from(store.listeners)
      for (let i = 0; i < listeners.length; i += 1) {
        try {
          listeners[i]()
        } catch (error) {
          /* one broken subscriber must not stop the others */
        }
      }
    }

    function openPanel(sessionId) {
      setStoreState({
        open: true,
        currentSessionId: sessionId ? String(sessionId) : '',
        seq: store.state.seq + 1,
      })
    }

    function closePanel() {
      if (store.state.open) setStoreState({ open: false })
    }

    // React 18 ships useSyncExternalStore; the useState/useEffect fallback is
    // only there for an older React runtime.
    const useAskStore = typeof React.useSyncExternalStore === 'function'
      ? function useAskStore() {
          return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
        }
      : function useAskStore() {
          const [snapshot, setSnapshot] = React.useState(getSnapshot)
          React.useEffect(() => subscribe(() => setSnapshot(getSnapshot())), [])
          return snapshot
        }

    /** Last session id seen by the header entry; lets the floating button
     *  treat the conversation currently on screen as "current". */
    let lastHeaderSessionId = ''

    // ---------------------------------------------------------------------
    // Conversation list helpers
    // ---------------------------------------------------------------------

    function workspaceName(workspace, zh) {
      if (!workspace) return zh ? '未命名工作区' : 'Untitled workspace'
      const title = workspace.title ? String(workspace.title) : ''
      if (title) return title
      if (workspace.path) return String(workspace.path)
      return workspace.id ? String(workspace.id) : (zh ? '未命名工作区' : 'Untitled workspace')
    }

    function sessionTitle(session, zh) {
      if (session.title && String(session.title).trim()) return String(session.title)
      if (session.blank === true) return zh ? '新对话' : 'New chat'
      return String(session.sessionId || '')
    }

    function optionLabel(session, zh) {
      const parts = [sessionTitle(session, zh)]
      parts.push(session.running === true ? (zh ? '运行中' : 'running') : (zh ? '空闲' : 'idle'))
      if (session.current === true) parts.push(zh ? '当前' : 'current')
      return parts.join(' · ')
    }

    /** Normalise the grouped response into { groups, all } and skip junk. */
    function flattenWorkspaces(workspaces) {
      const groups = []
      const all = []
      const list = Array.isArray(workspaces) ? workspaces : []
      for (let i = 0; i < list.length; i += 1) {
        const workspace = list[i]
        if (!workspace || typeof workspace !== 'object') continue
        const sessions = Array.isArray(workspace.sessions)
          ? workspace.sessions.filter(item => item && typeof item === 'object' && item.sessionId)
          : []
        const key = String(workspace.id || workspace.path || ('ws-' + i))
        groups.push({ key, workspace, sessions })
        for (let j = 0; j < sessions.length; j += 1) {
          all.push({ session: sessions[j], workspace })
        }
      }
      return { groups, all }
    }

    /**
     * Default selection:
     *   - keep `preferredId` when it still exists (used by refresh / new chat);
     *   - when opened with a current session: first non-current idle session,
     *     else first non-current session, else the first session at all;
     *   - when opened without one: the first session.
     */
    function pickSelection(workspaces, currentId, preferredId) {
      const all = flattenWorkspaces(workspaces).all
      if (all.length === 0) return ''
      if (preferredId) {
        for (let i = 0; i < all.length; i += 1) {
          if (all[i].session.sessionId === preferredId) return preferredId
        }
      }
      if (currentId) {
        const isCurrent = item =>
          item.session.current === true || item.session.sessionId === currentId
        let firstNonCurrent = null
        let firstIdleNonCurrent = null
        for (let i = 0; i < all.length; i += 1) {
          const item = all[i]
          if (isCurrent(item)) continue
          if (firstNonCurrent === null) firstNonCurrent = item.session.sessionId
          if (firstIdleNonCurrent === null && item.session.running !== true) {
            firstIdleNonCurrent = item.session.sessionId
          }
          if (firstIdleNonCurrent !== null) break
        }
        if (firstIdleNonCurrent !== null) return firstIdleNonCurrent
        if (firstNonCurrent !== null) return firstNonCurrent
      }
      return all[0].session.sessionId
    }

    // ---------------------------------------------------------------------
    // Inline style objects
    // ---------------------------------------------------------------------

    const styles = {
      backdrop: {
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        padding: 'clamp(8px, 3vw, 24px)',
        boxSizing: 'border-box',
        background: 'rgba(0,0,0,.32)',
      },
      dialog: {
        flex: '0 1 auto',
        display: 'flex',
        flexDirection: 'column',
        width: 'min(420px, 100%)',
        maxWidth: '94vw',
        maxHeight: '86vh',
        boxSizing: 'border-box',
        borderRadius: '14px',
        border: '1px solid ' + C.border,
        background: C.bg1,
        color: C.fg,
        boxShadow: '0 18px 56px rgba(0,0,0,.28)',
        fontSize: '13px',
        lineHeight: 1.5,
        overflow: 'hidden',
        outline: 'none',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '12px 12px 12px 16px',
        borderBottom: '1px solid ' + C.border,
        flex: 'none',
        minWidth: 0,
      },
      headerIcon: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: C.fg2,
        flex: 'none',
      },
      title: {
        flex: '1 1 auto',
        minWidth: 0,
        margin: 0,
        fontSize: '14px',
        fontWeight: 600,
        lineHeight: 1.4,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      body: {
        padding: '14px 16px 16px',
        overflowY: 'auto',
        overflowX: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        flex: '1 1 auto',
        minHeight: 0,
        boxSizing: 'border-box',
      },
      block: {
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        minWidth: 0,
      },
      labelRow: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        minWidth: 0,
      },
      label: {
        fontSize: '12px',
        fontWeight: 600,
        color: C.fg2,
        lineHeight: 1.4,
      },
      hint: {
        fontSize: '11.5px',
        color: C.fg2,
        lineHeight: 1.5,
        overflowWrap: 'anywhere',
        minWidth: 0,
      },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        minWidth: 0,
      },
      spacer: { flex: '1 1 auto' },
      notice: {
        padding: '9px 11px',
        borderRadius: '8px',
        border: '1px solid ' + C.border,
        background: C.bg2,
        color: C.fg,
        fontSize: '12.5px',
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
      noticeError: {
        borderColor: C.error,
        color: C.error,
      },
      sending: {
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid ' + C.border,
        background: C.bg2,
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        minWidth: 0,
      },
      timer: {
        fontFamily: C.mono,
        fontVariantNumeric: 'tabular-nums',
        color: C.fg2,
        marginLeft: '6px',
        whiteSpace: 'nowrap',
        fontSize: '12px',
      },
      answerBox: {
        margin: 0,
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid ' + C.border,
        background: C.bg2,
        color: C.fg,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
        fontFamily: 'inherit',
        fontSize: '13px',
        lineHeight: 1.65,
        maxHeight: '260px',
        overflowY: 'auto',
        minHeight: '44px',
        boxSizing: 'border-box',
        outline: 'none',
      },
      failure: {
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid ' + C.error,
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        fontSize: '12.5px',
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      },
    }

    // ---------------------------------------------------------------------
    // Icons
    // ---------------------------------------------------------------------

    function BubbleIcon(props) {
      const size = (props && props.size) || 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, h('path', { d: 'M21 15a2 2 0 0 1-2 2H8l-4 3.5V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z' }))
    }

    // ---------------------------------------------------------------------
    // Entry 1: header button
    // ---------------------------------------------------------------------

    function HeaderAsk(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const zh = isChinese()
      const label = zh ? '向其他对话提问' : 'Ask another conversation'

      React.useEffect(() => {
        if (sessionId) lastHeaderSessionId = sessionId
      }, [sessionId])

      return h('button', {
        type: 'button',
        className: 'dsh-ask-header-btn',
        title: label,
        'aria-label': label,
        onClick: () => openPanel(sessionId),
      },
      h(BubbleIcon, { size: 15 }),
      h('span', null, zh ? '提问' : 'Ask'))
    }

    // ---------------------------------------------------------------------
    // Entry 2 (part): floating button
    // ---------------------------------------------------------------------

    function FloatingAsk() {
      const zh = isChinese()
      const label = zh ? '向其他对话提问' : 'Ask another conversation'
      return h('button', {
        type: 'button',
        className: 'dsh-ask-fab',
        title: label,
        'aria-label': label,
        onClick: () => openPanel(lastHeaderSessionId || ''),
      }, h('span', { 'aria-hidden': 'true', style: { lineHeight: 1 } }, '💬'))
    }

    // ---------------------------------------------------------------------
    // The panel
    // ---------------------------------------------------------------------

    function Panel(props) {
      const zh = isChinese()
      const openCurrentId = props && props.openCurrentSessionId ? String(props.openCurrentSessionId) : ''
      const currentRef = React.useRef(openCurrentId)
      const mountedRef = React.useRef(true)

      const [list, setList] = React.useState({ status: 'loading', workspaces: [], total: 0, error: null })
      const listSeqRef = React.useRef(0)
      const [selectedId, setSelectedId] = React.useState('')
      const selectedRef = React.useRef('')

      const [question, setQuestion] = React.useState('')
      const [timeoutSeconds, setTimeoutSeconds] = React.useState(120)
      const [sending, setSending] = React.useState(false)
      const [elapsed, setElapsed] = React.useState(0)
      const [sendingTitle, setSendingTitle] = React.useState('')
      const [answer, setAnswer] = React.useState(null)
      const [failure, setFailure] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [creating, setCreating] = React.useState(false)
      const [copied, setCopied] = React.useState(false)

      const textareaRef = React.useRef(null)
      const abortRef = React.useRef(null)
      const requestSeqRef = React.useRef(0)
      const cancelIntentRef = React.useRef('')
      const copyTimerRef = React.useRef(0)

      const loadList = React.useCallback(async function loadListInner(options) {
        const opts = options || {}
        const seq = (listSeqRef.current += 1)
        setList(prev => Object.assign({}, prev, { status: 'loading', error: null }))
        const query = { _: String(Date.now()) }
        if (currentRef.current) query.current = currentRef.current
        try {
          const response = await fetch(apiUrl(PATHS.list, query), {
            cache: 'no-store',
            headers: { accept: 'application/json' },
          })
          const body = await readJson(response)
          if (!mountedRef.current || seq !== listSeqRef.current) return false
          if (!body || body.ok !== true) {
            throw new Error((body && body.message) || ('HTTP ' + response.status))
          }
          const workspaces = Array.isArray(body.workspaces) ? body.workspaces : []
          const all = flattenWorkspaces(workspaces).all
          const next = pickSelection(workspaces, currentRef.current, opts.select || selectedRef.current)
          selectedRef.current = next
          setSelectedId(next)
          setList({
            status: 'ready',
            workspaces,
            total: Number.isFinite(body.total) ? body.total : all.length,
            error: null,
          })
          // A successful reload supersedes an earlier list-loading error notice.
          setNotice(prev => (prev && prev.scope === 'list' ? null : prev))
          return true
        } catch (error) {
          if (!mountedRef.current || seq !== listSeqRef.current) return false
          const message = String((error && error.message) || error)
          setList(prev => Object.assign({}, prev, {
            status: prev.workspaces && prev.workspaces.length ? 'ready' : 'error',
            error: message,
          }))
          setNotice({
            tone: 'error',
            scope: 'list',
            text: (zh ? '加载对话列表失败：' : 'Failed to load conversations: ') + message,
          })
          return false
        }
      }, [zh])

      // Mount: load the list, focus the textarea, wire Esc, and clean up
      // timers / in-flight request on unmount.
      React.useEffect(() => {
        mountedRef.current = true
        loadList()
        return () => {
          mountedRef.current = false
          listSeqRef.current += 1
          requestSeqRef.current += 1
          cancelIntentRef.current = 'unmount'
          const controller = abortRef.current
          abortRef.current = null
          if (controller) {
            try { controller.abort() } catch (error) { /* already settled */ }
          }
          if (copyTimerRef.current) {
            window.clearTimeout(copyTimerRef.current)
            copyTimerRef.current = 0
          }
        }
      }, [loadList])

      React.useEffect(() => {
        const timer = window.setTimeout(() => {
          try {
            if (textareaRef.current && typeof textareaRef.current.focus === 'function') {
              textareaRef.current.focus()
            }
          } catch (error) { /* focus is best effort */ }
        }, 0)
        return () => window.clearTimeout(timer)
      }, [])

      React.useEffect(() => {
        const onKeyDown = event => {
          if (event.defaultPrevented || event.isComposing) return
          if (event.key === 'Escape' || event.key === 'Esc') {
            event.stopPropagation()
            closePanel()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [])

      React.useEffect(() => {
        if (!sending) {
          setElapsed(0)
          return undefined
        }
        const startedAt = Date.now()
        setElapsed(0)
        const timer = window.setInterval(() => {
          setElapsed(Math.floor((Date.now() - startedAt) / 1000))
        }, 250)
        return () => window.clearInterval(timer)
      }, [sending])

      const handleTextareaKeyDown = event => {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
        if (event.nativeEvent && event.nativeEvent.isComposing) return
        event.preventDefault()
        if (canSend) send()
      }

      const cancelWait = () => {
        if (!sending) return
        cancelIntentRef.current = 'cancel'
        const controller = abortRef.current
        if (controller) {
          try { controller.abort() } catch (error) { /* already settled */ }
        }
      }

      const send = async () => {
        if (sending || creating) return
        const text = question.trim()
        if (!text) return
        const entry = selectedEntry
        if (!entry) {
          setNotice({
            tone: 'info',
            text: zh ? '还没有可提问的目标对话，请先新建或选择一个对话。' : 'There is no target conversation yet. Create or select one first.',
          })
          return
        }
        const target = entry.session
        const targetTitle = sessionTitle(target, zh)
        const myId = (requestSeqRef.current += 1)
        cancelIntentRef.current = ''
        const controller = new AbortController()
        abortRef.current = controller
        setNotice(null)
        setAnswer(null)
        setFailure(null)
        setCopied(false)
        setSendingTitle(targetTitle)
        setSending(true)
        try {
          const response = await fetch(apiUrl(PATHS.ask), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({
              sessionId: target.sessionId,
              question: text,
              timeoutSeconds,
              fromSessionId: currentRef.current || '',
            }),
            cache: 'no-store',
            signal: controller.signal,
          })
          const body = await readJson(response)
          if (requestSeqRef.current !== myId || !mountedRef.current) return
          if (!body || typeof body !== 'object') {
            throw new Error((zh ? '服务器返回了无法解析的响应（HTTP ' : 'Unreadable server response (HTTP ') + response.status + '）')
          }
          if (body.ok === true) {
            setAnswer({
              text: typeof body.text === 'string' ? body.text : '',
              title: body.title ? String(body.title) : targetTitle,
              sessionId: body.sessionId ? String(body.sessionId) : String(target.sessionId),
              queued: body.queued === true,
            })
            setQuestion('')
          } else {
            const status = typeof body.status === 'string' ? body.status : 'error'
            const fallback = status === 'timeout'
              ? (zh ? '等待超时，对方还没有回答。' : 'Timed out before a reply arrived.')
              : (zh ? '提问失败。' : 'The request failed.')
            setFailure({
              status,
              message: typeof body.message === 'string' && body.message ? body.message : fallback,
              code: body.code ? String(body.code) : '',
              queued: body.queued === true || status === 'timeout',
              requestId: body.requestId ? String(body.requestId) : '',
            })
          }
        } catch (error) {
          if (controller.signal.aborted) {
            if (cancelIntentRef.current === 'cancel' && requestSeqRef.current === myId && mountedRef.current) {
              setNotice({
                tone: 'info',
                text: zh
                  ? '已取消等待。问题仍留在对方会话中（对方忙碌时会排队），之后仍可能被处理；回答不会显示在这里。'
                  : 'Stopped waiting. The question stays with the other conversation (queued if it is busy) and may still be handled later; its reply will not be shown here.',
              })
            }
            return
          }
          if (requestSeqRef.current !== myId || !mountedRef.current) return
          const message = String((error && error.message) || error)
          setFailure({
            status: 'network',
            message: (zh ? '网络或请求错误：' : 'Network or request error: ') + message,
            code: 'network',
            queued: false,
            requestId: '',
          })
        } finally {
          if (requestSeqRef.current === myId) {
            abortRef.current = null
            if (mountedRef.current) setSending(false)
          }
        }
      }

      const copyAnswer = async () => {
        if (!answer) return
        const text = answer.text || ''
        let ok = false
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text)
            ok = true
          }
        } catch (error) {
          ok = false
        }
        if (!ok) {
          // Fallback for contexts where the async clipboard API is blocked.
          try {
            const helper = document.createElement('textarea')
            helper.value = text
            helper.setAttribute('readonly', '')
            helper.style.position = 'fixed'
            helper.style.left = '-9999px'
            helper.style.top = '0'
            helper.style.opacity = '0'
            document.body.appendChild(helper)
            helper.select()
            ok = document.execCommand('copy')
            document.body.removeChild(helper)
          } catch (error) {
            ok = false
          }
        }
        if (!mountedRef.current) return
        if (ok) {
          setCopied(true)
          if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
          copyTimerRef.current = window.setTimeout(() => {
            copyTimerRef.current = 0
            if (mountedRef.current) setCopied(false)
          }, 2000)
        } else {
          setNotice({
            tone: 'error',
            text: zh ? '复制失败，请手动选中回答文本后复制。' : 'Copy failed; select the reply text and copy it manually.',
          })
        }
      }

      const createSession = async () => {
        if (creating) return
        const workspace = targetWorkspace
        if (!workspace || !workspace.id) {
          setNotice({
            tone: 'info',
            text: zh
              ? '还没有可用的工作区或对话。请先在 DSH 中打开一个工作区，再回来新建对话。'
              : 'No workspace or conversation is available yet. Open a workspace in DSH first, then come back to create one.',
          })
          return
        }
        setCreating(true)
        setNotice(null)
        try {
          const response = await fetch(apiUrl(PATHS.newSession), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ workspaceId: workspace.id }),
            cache: 'no-store',
          })
          const body = await readJson(response)
          if (!mountedRef.current) return
          if (!body || typeof body !== 'object') throw new Error('HTTP ' + response.status)
          if (body.ok !== true) {
            throw new Error(body.message || (body.code ? String(body.code) : ('HTTP ' + response.status)))
          }
          if (!body.sessionId) {
            throw new Error(zh ? '服务器没有返回新对话的 sessionId' : 'The server did not return a sessionId for the new conversation')
          }
          const newId = String(body.sessionId)
          let listed = await loadList({ select: newId })
          if (listed && mountedRef.current && selectedRef.current !== newId) {
            // The host may persist the new conversation a moment after replying.
            await wait(500)
            if (mountedRef.current) listed = await loadList({ select: newId })
          }
          if (!mountedRef.current) return
          if (listed) {
            const label = body.title ? String(body.title) : newId
            const late = selectedRef.current !== newId
            setNotice({
              tone: 'info',
              text: (zh ? '已新建对话：' : 'New conversation: ') + label +
                (late ? (zh ? '（它还没有出现在列表中，请稍后点「刷新」）' : ' (not in the list yet; click Refresh in a moment)') : ''),
            })
          }
        } catch (error) {
          if (!mountedRef.current) return
          setNotice({
            tone: 'error',
            text: (zh ? '新建对话失败：' : 'Failed to create a conversation: ') + String((error && error.message) || error),
          })
        } finally {
          if (mountedRef.current) setCreating(false)
        }
      }

      // ---- derived values for this render ----
      const view = flattenWorkspaces(list.workspaces)
      const groups = view.groups
      const all = view.all
      const nonEmptyGroups = groups.filter(group => group.sessions.length > 0)
      const selectedEntry = all.find(item => item.session.sessionId === selectedId) || null
      const firstWorkspace = groups.length > 0 ? groups[0].workspace : null
      const targetWorkspace = selectedEntry ? selectedEntry.workspace : firstWorkspace
      const selectedTitle = selectedEntry ? sessionTitle(selectedEntry.session, zh) : ''
      const targetWsName = targetWorkspace ? workspaceName(targetWorkspace, zh) : ''
      const loadingList = list.status === 'loading'
      const trimmed = question.trim()
      const canSend = !sending && !creating && !!selectedEntry && trimmed.length > 0

      let listHint = ''
      if (all.length === 0) {
        if (list.status === 'error') {
          listHint = zh ? '对话列表加载失败，请点「刷新」重试。' : 'Could not load conversations. Click Refresh to retry.'
        } else if (loadingList || list.status === 'loading') {
          listHint = zh ? '正在加载对话列表…' : 'Loading conversations…'
        } else if (groups.length === 0) {
          listHint = zh
            ? '还没有可用的工作区。请先在 DSH 中打开一个工作区，再回来新建对话。'
            : 'No workspace is available yet. Open a workspace in DSH first, then come back to create a conversation.'
        } else {
          listHint = zh
            ? '这里还没有对话，点击「新建对话」在该工作区中创建一个。'
            : 'No conversations here yet. Click “New chat” to create one in this workspace.'
        }
      }

      let sendHint = zh ? '发送问题（Ctrl/⌘ + Enter）' : 'Send the question (Ctrl/⌘ + Enter)'
      if (sending) sendHint = zh ? '正在等待对方回答' : 'Waiting for the reply'
      else if (creating) sendHint = zh ? '正在新建对话' : 'Creating a conversation'
      else if (!selectedEntry) sendHint = zh ? '请先选择一个目标对话' : 'Select a target conversation first'
      else if (trimmed.length === 0) sendHint = zh ? '请先输入问题' : 'Type a question first'

      // ---- pieces of the panel ----
      const header = h('div', { style: styles.header },
        h('span', { style: styles.headerIcon, 'aria-hidden': 'true' }, h(BubbleIcon, { size: 17 })),
        h('h2', { style: styles.title }, zh ? '向其他对话提问' : 'Ask another conversation'),
        h('button', {
          type: 'button',
          className: 'dsh-ask-close',
          onClick: closePanel,
          title: zh ? '关闭' : 'Close',
          'aria-label': zh ? '关闭' : 'Close',
        }, h('span', { 'aria-hidden': 'true' }, '×')))

      const noticeEl = notice === null ? null : h('div', {
        key: 'notice',
        role: 'status',
        style: notice.tone === 'error' ? Object.assign({}, styles.notice, styles.noticeError) : styles.notice,
      }, notice.text)

      const targetSection = h('div', { key: 'target', style: styles.block },
        h('div', { style: styles.labelRow },
          h('label', {
            htmlFor: all.length > 0 ? 'dsh-ask-target' : undefined,
            style: styles.label,
          }, zh ? '目标对话' : 'Target conversation'),
          h('button', {
            type: 'button',
            className: 'dsh-ask-ghost',
            disabled: loadingList || creating || sending,
            onClick: () => { if (!loadingList && !creating && !sending) loadList() },
            title: zh ? '刷新对话列表' : 'Refresh conversations',
            'aria-label': zh ? '刷新对话列表' : 'Refresh conversations',
          }, loadingList ? (zh ? '刷新中…' : 'Refreshing…') : (zh ? '刷新' : 'Refresh'))),
        all.length > 0
          ? h('select', {
              id: 'dsh-ask-target',
              className: 'dsh-ask-field',
              value: selectedId,
              disabled: sending || creating,
              title: selectedTitle || undefined,
              'aria-label': zh ? '目标对话' : 'Target conversation',
              onChange: event => {
                const value = event.target.value || ''
                selectedRef.current = value
                setSelectedId(value)
              },
            }, nonEmptyGroups.map(group => h('optgroup', {
              key: group.key,
              label: workspaceName(group.workspace, zh),
            }, group.sessions.map(session => h('option', {
              key: session.sessionId,
              value: session.sessionId,
            }, optionLabel(session, zh))))))
          : h('div', { style: Object.assign({}, styles.hint, { padding: '8px 0' }), role: 'status' }, listHint),
        selectedEntry && targetWorkspace
          ? h('div', { style: styles.hint, title: targetWorkspace.path || '' },
              (zh ? '所属工作区：' : 'Workspace: ') + targetWsName + (targetWorkspace.path ? ' · ' + targetWorkspace.path : ''))
          : null)

      const newSessionBlock = h('div', { key: 'new-session', style: styles.row },
        h('button', {
          type: 'button',
          className: 'dsh-ask-btn',
          disabled: creating || loadingList || sending,
          onClick: createSession,
          title: targetWsName
            ? (zh ? '在「' + targetWsName + '」中新建对话' : 'Create a conversation in “' + targetWsName + '”')
            : (zh ? '新建对话' : 'New chat'),
          'aria-label': zh ? '新建对话' : 'New chat',
        }, creating ? (zh ? '新建中…' : 'Creating…') : (zh ? '新建对话' : 'New chat')),
        h('span', { style: Object.assign({}, styles.hint, { flex: '1 1 140px' }) },
          targetWsName
            ? (zh ? '在「' + targetWsName + '」中新建一个对话' : 'Create a conversation in “' + targetWsName + '”')
            : (zh ? '还没有可用的工作区' : 'No workspace available')))

      const questionBlock = h('div', { key: 'question', style: styles.block },
        h('div', { style: styles.labelRow },
          h('label', { htmlFor: 'dsh-ask-question', style: styles.label }, zh ? '问题' : 'Question'),
          h('span', { style: styles.hint }, zh ? 'Ctrl/⌘ + Enter 发送' : 'Ctrl/⌘ + Enter to send')),
        h('textarea', {
          id: 'dsh-ask-question',
          ref: textareaRef,
          className: 'dsh-ask-field dsh-ask-scroll',
          rows: 4,
          value: question,
          disabled: sending,
          placeholder: zh ? '输入要问对方对话的问题…' : 'Type a question for the other conversation…',
          'aria-label': zh ? '问题' : 'Question',
          onChange: event => setQuestion(event.target.value),
          onKeyDown: handleTextareaKeyDown,
        }))

      const sendRow = h('div', { key: 'send-row', style: styles.row },
        h('label', { htmlFor: 'dsh-ask-timeout', style: Object.assign({}, styles.label, { fontWeight: 500 }) },
          zh ? '超时' : 'Timeout'),
        h('select', {
          id: 'dsh-ask-timeout',
          className: 'dsh-ask-field',
          style: { width: 'auto', flex: '0 0 auto' },
          value: String(timeoutSeconds),
          disabled: sending,
          'aria-label': zh ? '等待回答的超时时间' : 'Timeout for the reply',
          title: zh ? '等待回答的最长时间' : 'Longest time to wait for a reply',
          onChange: event => {
            const next = Number(event.target.value)
            if (TIMEOUT_OPTIONS.indexOf(next) >= 0) setTimeoutSeconds(next)
          },
        }, TIMEOUT_OPTIONS.map(seconds => h('option', { key: seconds, value: String(seconds) },
          zh ? seconds + ' 秒' : seconds + ' s'))),
        h('span', { style: styles.spacer }),
        h('button', {
          type: 'button',
          className: 'dsh-ask-primary',
          disabled: !canSend,
          onClick: send,
          title: sendHint,
          'aria-label': sending ? (zh ? '正在等待回答' : 'Waiting for the reply') : (zh ? '发送问题' : 'Send question'),
        }, sending ? (zh ? '等待回答…' : 'Waiting…') : (zh ? '发送' : 'Send')))

      const sendingBlock = sending ? h('div', { key: 'sending', style: styles.sending },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '8px', minWidth: 0 } },
          h('span', { className: 'dsh-ask-spin', 'aria-hidden': 'true' }),
          h('div', { style: { flex: '1 1 auto', minWidth: 0, lineHeight: 1.55, overflowWrap: 'anywhere' } },
            zh
              ? '已发送到《' + sendingTitle + '》，等待回答…（对方忙碌时会自动排队）'
              : 'Sent to “' + sendingTitle + '”, waiting for a reply… (queued automatically if the other conversation is busy)',
            h('span', { style: styles.timer, 'aria-hidden': 'true' }, formatElapsed(elapsed)))),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'dsh-ask-btn',
            onClick: cancelWait,
            title: zh ? '取消等待（问题仍留在对方那里）' : 'Stop waiting (the question stays with the other conversation)',
            'aria-label': zh ? '取消等待' : 'Stop waiting',
          }, zh ? '取消等待' : 'Stop waiting'))) : null

      const failureBlock = failure ? h('div', { key: 'failure', role: 'status', style: styles.failure },
        h('div', { style: { fontWeight: 600, color: C.error } },
          failure.status === 'timeout'
            ? (zh ? '等待超时' : 'Timed out')
            : failure.status === 'rejected'
              ? (zh ? '提问被拒绝' : 'Request rejected')
              : failure.status === 'network'
                ? (zh ? '请求失败' : 'Request failed')
                : (zh ? '未获得回答' : 'No reply')),
        h('div', { style: { color: C.fg } }, failure.message),
        failure.queued
          ? h('div', { style: { color: C.fg2, fontSize: '12px' } },
              zh
                ? '问题仍在对方队列中：对方有空时会继续处理；回答不会自动显示在这里，可稍后到该对话中查看。'
                : 'The question is still queued with the other conversation. It may be handled later, but the reply will not appear here automatically; check that conversation later.')
          : null,
        failure.code && failure.code !== 'network'
          ? h('div', { style: { color: C.fg2, fontSize: '11px', fontFamily: C.mono, overflowWrap: 'anywhere' } },
              (zh ? '错误码：' : 'Code: ') + failure.code + (failure.requestId ? ' · ' + failure.requestId : ''))
          : null) : null

      const answerBlock = answer ? h('div', { key: 'answer', style: styles.block },
        h('div', { style: styles.labelRow },
          h('span', { id: 'dsh-ask-answer-label', style: styles.label }, zh ? '对方回答' : 'Reply'),
          h('button', {
            type: 'button',
            className: 'dsh-ask-ghost',
            onClick: copyAnswer,
            title: copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制回答' : 'Copy reply'),
            'aria-label': copied ? (zh ? '已复制回答' : 'Reply copied') : (zh ? '复制回答' : 'Copy reply'),
          }, copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy'))),
        h('div', { style: styles.hint },
          zh ? '来自《' + answer.title + '》' : 'From “' + answer.title + '”'),
        h('pre', {
          tabIndex: 0,
          className: 'dsh-ask-scroll',
          'aria-labelledby': 'dsh-ask-answer-label',
          style: styles.answerBox,
        }, answer.text ? answer.text : (zh ? '（对方返回了空回答）' : '(The other side returned an empty reply)'))) : null

      const body = h('div', { key: 'body', className: 'dsh-ask-scroll', style: styles.body },
        noticeEl,
        targetSection,
        newSessionBlock,
        questionBlock,
        sendRow,
        sendingBlock,
        failureBlock,
        answerBlock)

      return h('div', {
        className: 'dsh-ask-scope',
        style: styles.backdrop,
        onMouseDown: event => {
          if (event.target === event.currentTarget) closePanel()
        },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': zh ? '向其他对话提问' : 'Ask another conversation',
        tabIndex: -1,
        style: styles.dialog,
      }, header, body))
    }

    // ---------------------------------------------------------------------
    // Entry 2: shell overlay (floating button + drawer)
    // ---------------------------------------------------------------------

    function ShellOverlay() {
      const snapshot = useAskStore()
      return h(React.Fragment, null,
        snapshot.open
          ? h(Panel, { key: snapshot.seq, openCurrentSessionId: snapshot.currentSessionId })
          : h(FloatingAsk, null))
    }

    // ---------------------------------------------------------------------
    // Registration
    // ---------------------------------------------------------------------

    /** @param {import('@deepseek-ai/cordis').Context} ctx */
    function apply(ctx) {
      ensureStyle()

      // Header entry next to the session title. `inject` receives the session
      // id of the header being rendered (same pattern as dsh-session-manager).
      ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'dsh-ask:header',
        order: 70,
        label: () => (isChinese() ? '向其他对话提问' : 'Ask another conversation'),
        inject: sessionId => ({ sessionId }),
      }, HeaderAsk)))

      // Floating button and the drawer share one module-level store, so the
      // header button's click opens the overlay's panel.
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-ask:overlay',
        order: 70,
      }, ShellOverlay)))
    }

    return { inject: ['slots'], apply }
  },
})
