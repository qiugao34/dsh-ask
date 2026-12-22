/**
 * dsh-ask — ask a question in another DSH conversation.
 *
 * Host side: two model tools and three small same-origin HTTP routes used by
 * the web client in client.js. A question is submitted through the public
 * sessionController.prompt API, so it arrives in the target conversation as a
 * real user message (source.kind === 'user', source.rpcId === requestId) and
 * the target model answers it on its next turn. Because this plugin calls the
 * controller from its own Host context (no invocation), source.principal is
 * absent: the target sees an ordinary owner message and cannot tell who asked.
 */

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * dsh packages resolve from the DSH installation. A locally linked bundle is
 * loaded from its real directory, so the bare specifier may not resolve from
 * there; in that case ask the installation's own resolver for the entry.
 */
async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod.defineTool === 'function') return mod.defineTool
  } catch { /* fall through to the installation resolver */ }
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) candidates.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  let lastError
  for (const installDir of candidates) {
    try {
      const req = createRequire(join(installDir, 'package.json'))
      const mod = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-tools')).href)
      if (typeof mod.defineTool === 'function') return mod.defineTool
      lastError = new Error('@deepseek-ai/dsh-tools has no defineTool export')
    } catch (error) {
      lastError = error
    }
  }
  throw new Error('dsh-ask: cannot resolve @deepseek-ai/dsh-tools: ' + (lastError ? lastError.message : 'no DSH installation directory'))
}

const defineTool = await loadDefineTool()

export const name = 'dsh-ask'
export const inject = ['tools']

const LIST_PATH = '/dsh-ask/list'
const ASK_PATH = '/dsh-ask/ask'
const NEW_SESSION_PATH = '/dsh-ask/new-session'

const DEFAULT_TIMEOUT_SECONDS = 120
const MIN_TIMEOUT_SECONDS = 5
const MAX_TIMEOUT_SECONDS = 600
const MAX_QUESTION_CHARS = 12_000
const ASK_TIMEOUT_MS = 20_000

/** Active waits, used only to reject cycles in the ask graph. */
const activeWaits = new Set()

function normalizeId(value) {
  return typeof value === 'string' ? value.replace(/^session-/, '') : ''
}

/** Conversations created from this plugin stay askable while DSH marks them blank. */
const freshlyCreated = new Set()

/**
 * Mirror the default conversation sidebar's visibility rules:
 * hidden-origin sessions (subagent / side), archived sessions, and blank
 * sessions other than the current one (or one freshly created here) are not
 * askable conversations. Forked conversations (parentSession without an
 * origin) stay visible, just as they do in the sidebar.
 */
function isVisibleConversation(item, registry, currentSessionId) {
  if (!item || typeof item.sessionId !== 'string') return false
  if (item.origin === 'subagent' || item.origin === 'side') return false
  const id = normalizeId(item.sessionId)
  let archived = []
  try {
    archived = registry && Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []
  } catch {
    archived = []
  }
  for (const raw of archived) {
    if (normalizeId(raw) === id) return false
  }
  if (item.blank === true) {
    const isCurrent = Boolean(currentSessionId) && normalizeId(currentSessionId) === id
    if (!isCurrent && !freshlyCreated.has(id)) return false
  }
  return true
}

function service(ctx, key) {
  try {
    const value = typeof ctx.get === 'function' ? ctx.get(key) : undefined
    return value !== undefined ? value : ctx[key]
  } catch {
    return undefined
  }
}

function errorMessage(error) {
  if (error && typeof error === 'object') {
    const message = typeof error.message === 'string' ? error.message : ''
    const code = typeof error.code === 'string' ? error.code : ''
    return message || code || String(error)
  }
  return String(error)
}

function errorCode(error) {
  return error && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined
}

function timeoutSecondsOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_TIMEOUT_SECONDS
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_SECONDS
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(n)))
}

function makeSignal(timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, dispose: () => clearTimeout(timer) }
}

/**
 * Read all conversations, grouped by workspace, in a shape easy for the panel
 * and the model tool to consume. Passively reads titles; never activates a
 * conversation.
 */
async function listConversations(ctx, options = {}) {
  const sc = service(ctx, 'sessionController')
  const registry = service(ctx, 'workspaceRegistry')
  const query = service(ctx, 'sessionQuery')
  if (!sc || typeof sc.list !== 'function') throw new Error('sessionController 服务不可用')
  if (!registry || typeof registry.list !== 'function') throw new Error('workspaceRegistry 服务不可用')

  const clocks = makeSignal(ASK_TIMEOUT_MS)
  const signal = options.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([clocks.signal, options.signal])
    : clocks.signal

  try {
    const page = await sc.list({}, signal)
    const items = Array.isArray(page) ? page : (page && Array.isArray(page.items) ? page.items : [])
    const byId = new Map()
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string') continue
      if (item.blank !== true) freshlyCreated.delete(normalizeId(item.sessionId))
      if (!isVisibleConversation(item, registry, options.currentSessionId)) continue
      byId.set(item.sessionId, item)
    }
    const allWorkspaces = registry.list()
    const workspaces = []
    const titleIds = new Set()
    const seen = new Set()
    for (const workspace of allWorkspaces) {
      const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
      const sessions = []
      for (const rawId of ids) {
        const item = byId.get(rawId)
        if (!item) continue
        if (seen.has(rawId)) continue
        seen.add(rawId)
        titleIds.add(rawId)
        sessions.push({
          sessionId: rawId,
          title: '',
          running: Boolean(item.running),
          updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
          current: Boolean(options.currentSessionId) && normalizeId(rawId) === normalizeId(options.currentSessionId),
        })
      }
      sessions.sort((a, b) => b.updatedAt - a.updatedAt)
      workspaces.push({
        id: String(workspace.id),
        title: String(workspace.title || workspace.path || workspace.id || ''),
        path: String(workspace.path || ''),
        current: sessions.some((s) => s.current),
        sessions,
      })
    }

    if (query && typeof query.readTitleSnapshots === 'function' && titleIds.size > 0) {
      try {
        const idList = [...titleIds]
        const results = await query.readTitleSnapshots(idList, signal)
        const titles = new Map()
        if (Array.isArray(results)) {
          for (let i = 0; i < results.length; i += 1) {
            const result = results[i]
            if (result && result.status === 'fulfilled' && result.value && result.value.title) {
              const title = typeof result.value.title.title === 'string' ? result.value.title.title : ''
              if (title) titles.set(idList[i], title)
            }
          }
        }
        for (const workspace of workspaces) {
          for (const session of workspace.sessions) {
            const title = titles.get(session.sessionId)
            if (title) session.title = title
          }
        }
      } catch {
        // Titles are optional decoration; the list is still useful without them.
      }
    }

    return {
      ok: true,
      total: workspaces.reduce((sum, workspace) => sum + workspace.sessions.length, 0),
      workspaces,
    }
  } finally {
    clocks.dispose()
  }
}

/**
 * Resolve one target conversation. Returns the canonical list entry (with its
 * canonical sessionId and title), or undefined when the target is not an
 * ordinary workspace conversation.
 */
async function findTarget(ctx, sessionId, options = {}) {
  const sc = service(ctx, 'sessionController')
  const registry = service(ctx, 'workspaceRegistry')
  if (!sc || typeof sc.list !== 'function' || !registry || typeof registry.list !== 'function') return undefined
  const clocks = makeSignal(ASK_TIMEOUT_MS)
  const signal = options.signal && AbortSignal.any ? AbortSignal.any([clocks.signal, options.signal]) : clocks.signal
  try {
    const page = await sc.list({}, signal)
    const items = Array.isArray(page) ? page : (page && Array.isArray(page.items) ? page.items : [])
    const wanted = normalizeId(sessionId)
    let match
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string') continue
      if (normalizeId(item.sessionId) !== wanted) continue
      if (!isVisibleConversation(item, registry, options.currentSessionId)) continue
      match = item
      break
    }
    if (!match) return undefined
    let inWorkspace = false
    for (const workspace of registry.list()) {
      if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.some((id) => normalizeId(id) === wanted)) {
        inWorkspace = true
        break
      }
    }
    if (!inWorkspace) return undefined

    let title = ''
    const query = service(ctx, 'sessionQuery')
    if (query && typeof query.readTitle === 'function') {
      try {
        const snapshot = await query.readTitle(match.sessionId, signal)
        if (snapshot && typeof snapshot.title === 'string') title = snapshot.title
      } catch {
        // optional
      }
    }
    return {
      sessionId: match.sessionId,
      title,
      running: Boolean(match.running),
      updatedAt: typeof match.updatedAt === 'number' ? match.updatedAt : 0,
    }
  } finally {
    clocks.dispose()
  }
}

/** True when adding caller -> target would close a loop in the active wait graph. */
function wouldCreateCycle(caller, target) {
  if (!caller || !target) return false
  const from = normalizeId(caller)
  const to = normalizeId(target)
  const seen = new Set()
  const stack = [to]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === from) return true
    if (seen.has(current)) continue
    seen.add(current)
    for (const wait of activeWaits) {
      if (wait.from === current) stack.push(wait.to)
    }
  }
  return false
}

function rejected(sessionId, code, message, extra = {}) {
  return {
    ok: false,
    status: 'rejected',
    code,
    message,
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    ...extra,
  }
}

/**
 * Core ask operation. Resolves (never rejects for expected outcomes) to an
 * AskResult describing whether the target answered.
 */
async function askInConversation(ctx, input = {}) {
  const rawId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  const fromRaw = typeof input.fromSessionId === 'string' && input.fromSessionId.trim() !== ''
    ? input.fromSessionId.trim()
    : undefined
  const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(input.requestId)
    ? input.requestId
    : `dsh-ask-${randomUUID()}`

  if (!rawId) return rejected('', 'invalid_session', '缺少目标对话 id。')
  if (!question) return rejected(rawId, 'empty_question', '问题不能为空。')
  if (question.length > MAX_QUESTION_CHARS) {
    return rejected(rawId, 'question_too_long', `问题太长（最多 ${MAX_QUESTION_CHARS} 个字符）。`)
  }
  const timeoutSeconds = timeoutSecondsOf(input.timeoutSeconds)

  if (fromRaw && normalizeId(fromRaw) === normalizeId(rawId)) {
    return rejected(rawId, 'self', '不能向当前对话自身提问：请换一个目标对话。', { queued: false, delivered: false })
  }
  if (fromRaw && wouldCreateCycle(fromRaw, rawId)) {
    return rejected(
      rawId,
      'recursion',
      '检测到循环提问：这个对话正在（直接或间接）等待当前对话的回答。已拒绝，以免两边无限互相等待。',
      { queued: false, delivered: false },
    )
  }

  let target
  try {
    target = await findTarget(ctx, rawId, { signal: input.signal, currentSessionId: fromRaw })
  } catch (error) {
    if (input.signal && input.signal.aborted) {
      return rejected(rawId, 'cancelled', '已取消等待；如果问题已经发出，它仍留在对方对话中。', { queued: false, delivered: false })
    }
    return rejected(rawId, 'lookup_failed', `读取对话列表失败：${errorMessage(error)}`)
  }
  if (!target) {
    return rejected(rawId, 'not_found', '找不到这个对话（可能已删除或已归档），或者它不是当前工作区里的普通对话。')
  }

  const sc = service(ctx, 'sessionController')
  if (!sc || typeof sc.prompt !== 'function' || typeof sc.observeEvent !== 'function') {
    return rejected(target.sessionId, 'unsupported', '当前 DSH 版本不支持跨对话提问所需的 sessionController 接口。')
  }

  const wait = { from: fromRaw ? normalizeId(fromRaw) : '', to: normalizeId(target.sessionId), requestId }
  if (fromRaw) activeWaits.add(wait)

  let timedOut = false
  const controller = new AbortController()
  let externalAborted = false
  const timeoutTimer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutSeconds * 1000)
  const onAbort = () => {
    if (!timedOut) externalAborted = true
    controller.abort()
  }
  if (input.signal) {
    if (input.signal.aborted) onAbort()
    else input.signal.addEventListener('abort', onAbort, { once: true })
  }

  let currentTurn
  let ourTurn
  let queued = false
  let delivered = false
  let turnReason
  let turnError
  const textBlocks = []
  let promptError
  let streamError
  let promptPromise
  let iterator

  try {
    const stream = sc.observeEvent({ address: { kind: 'session', sessionId: target.sessionId } }, controller.signal)
    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      let step
      try {
        step = await iterator.next()
      } catch (error) {
        streamError = error
        break
      }
      if (!step || step.done) break
      const frame = step.value
      if (!frame) continue
      if (frame.type === 'ready') {
        if (promptPromise === undefined) {
          promptPromise = Promise.resolve()
            .then(() => sc.prompt({
              requestId,
              sessionId: target.sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: question }],
            }, controller.signal))
            .catch((error) => { promptError = error; controller.abort() })
        }
        continue
      }
      if (frame.type !== 'event' || !frame.event) continue
      const event = frame.event
      const data = event.data || {}
      if (event.type === 'turn/start') {
        currentTurn = data.turn
      } else if (event.type === 'agent/inbox/spliced') {
        if (hasRpcId(data, requestId)) queued = true
      } else if (event.type === 'user/message') {
        if (data.source && data.source.rpcId === requestId) {
          delivered = true
          ourTurn = currentTurn
        }
      } else if (event.type === 'assistant/message') {
        if (ourTurn !== undefined && data.turn === ourTurn) {
          const content = data.message && Array.isArray(data.message.content) ? data.message.content : []
          for (const block of content) {
            if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
              textBlocks.push(block.text)
            }
          }
        }
      } else if (event.type === 'turn/end') {
        if (ourTurn !== undefined && data.turn === ourTurn) {
          turnReason = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : 'completed'
          if (data.reason && data.reason.error && typeof data.reason.error.message === 'string') {
            turnError = data.reason.error.message
          }
          break
        }
      }
    }
  } finally {
    clearTimeout(timeoutTimer)
    if (input.signal) input.signal.removeEventListener('abort', onAbort)
    if (fromRaw) activeWaits.delete(wait)
    try { controller.abort() } catch { /* ignore */ }
    try { if (iterator && typeof iterator.return === 'function') await iterator.return() } catch { /* already closed */ }
  }

  const base = {
    sessionId: target.sessionId,
    ...(target.title ? { title: target.title } : {}),
    question,
    requestId,
    queued,
    delivered,
  }

  if (timedOut) {
    const message = delivered
      ? `等待 ${timeoutSeconds} 秒仍未等到对方完成回答（它可能还在处理，或在等待确认）。问题已送达，对方的回答之后会留在它的会话记录里。`
      : queued
        ? `等待 ${timeoutSeconds} 秒仍未轮到回答：对方对话正忙，问题已经排在它的队列里；稍后它会回答，届时回答留在对方的会话记录里。`
        : `等待 ${timeoutSeconds} 秒仍未看到对方接收问题；问题可能还在途中。请刷新列表确认目标仍在。`
    return {
      ok: false,
      status: 'timeout',
      code: 'timeout',
      message,
      ...base,
      queued: queued || delivered,
    }
  }
  if (externalAborted) {
    return rejected(target.sessionId, 'cancelled', '已取消等待；如果问题已经发出，它仍留在对方对话中。', base)
  }
  if (promptError) {
    const code = errorCode(promptError)
    if (code === 'session/not-found') {
      return rejected(target.sessionId, 'not_found', '这个对话已经不可用（可能刚被删除或归档）。', base)
    }
    if (code === 'session/writer-held') {
      return rejected(target.sessionId, 'writer_held', '这个对话正被另一个 DSH 实例占用，问题无法送入。请关闭另一个实例后重试。', base)
    }
    if (code === 'session/agent-busy') {
      return rejected(target.sessionId, 'busy', '对方对话暂时无法接收新消息，请稍后重试。', base)
    }
    return rejected(target.sessionId, 'prompt_failed', `问题没有送入对方对话：${errorMessage(promptError)}`, base)
  }
  if (streamError && ourTurn === undefined) {
    return rejected(target.sessionId, 'stream_failed', `监听对方对话失败：${errorMessage(streamError)}`, base)
  }
  if (ourTurn === undefined) {
    return rejected(target.sessionId, 'not_delivered', '没有看到问题进入对方的对话轮次（可能被拦截或未能送达）。请稍后重试。', base)
  }

  const text = textBlocks.join('\n\n').trim()
  if (text && (turnReason === undefined || turnReason === 'completed' || turnReason === 'max-tokens')) {
    return {
      ok: true,
      status: 'answered',
      message: '已回答。',
      ...base,
      text,
      ...(turnReason ? { turnReason } : {}),
    }
  }
  if (turnReason === 'error') {
    return {
      ok: false,
      status: 'error',
      code: 'target_error',
      message: `对方处理这个问题时出错：${turnError || '未知错误'}`,
      ...base,
      ...(turnReason ? { turnReason } : {}),
    }
  }
  if (text && (turnReason === 'aborted' || turnReason === 'interrupted')) {
    return {
      ok: false,
      status: 'error',
      code: 'interrupted',
      message: '对方没有回答完就中止了（可能被打断）。',
      ...base,
      text,
      ...(turnReason ? { turnReason } : {}),
    }
  }
  return {
    ok: false,
    status: 'error',
    code: 'no_answer',
    message: `对方这一轮结束了（${turnReason || '未知原因'}），但没有返回文本回答。`,
    ...base,
    ...(turnReason ? { turnReason } : {}),
  }
}

function hasRpcId(data, requestId) {
  for (const key of ['inserted', 'messages', 'claimed']) {
    const list = data && data[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (item && item.source && item.source.rpcId === requestId) return true
    }
  }
  return false
}

async function createConversation(ctx, workspaceId) {
  const sc = service(ctx, 'sessionController')
  const registry = service(ctx, 'workspaceRegistry')
  if (!sc || typeof sc.create !== 'function') {
    return rejected('', 'unsupported', '当前 DSH 版本不支持从面板新建对话。')
  }
  if (!registry || typeof registry.list !== 'function') {
    return rejected('', 'unsupported', 'workspaceRegistry 服务不可用。')
  }
  const workspaces = registry.list()
  const workspace = workspaces.find((w) => w && String(w.id) === String(workspaceId))
  if (!workspace) return rejected('', 'workspace_not_found', '找不到这个工作区。')
  try {
    const value = await sc.create({ workspaceId: workspace.id })
    if (!value || typeof value.sessionId !== 'string') {
      return rejected('', 'create_failed', '新建对话没有返回会话 id。')
    }
    freshlyCreated.add(normalizeId(value.sessionId))
    return { ok: true, sessionId: value.sessionId, workspaceId: workspace.id, title: '' }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'workspace/not-found') return rejected('', 'workspace_not_found', '找不到这个工作区。')
    return rejected('', 'create_failed', `新建对话失败：${errorMessage(error)}`)
  }
}

/* ------------------------------------------------------------------------- */
/* Tool definitions                                                          */
/* ------------------------------------------------------------------------- */

const ASK_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    status: { type: 'string', required: true },
    code: { type: 'string' },
    message: { type: 'string', required: true },
    sessionId: { type: 'string', required: true },
    title: { type: 'string' },
    question: { type: 'string' },
    text: { type: 'string' },
    queued: { type: 'boolean' },
    delivered: { type: 'boolean' },
    turnReason: { type: 'string' },
    requestId: { type: 'string' },
  },
}

const LIST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    total: { type: 'number', required: true },
    workspaces: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          path: { type: 'string', required: true },
          current: { type: 'boolean', required: true },
          sessions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                title: { type: 'string', required: true },
                running: { type: 'boolean', required: true },
                updatedAt: { type: 'number', required: true },
                current: { type: 'boolean', required: true },
              },
            },
          },
        },
      },
    },
  },
}

function renderList(value) {
  const lines = []
  for (const workspace of value.workspaces) {
    lines.push(`工作区「${workspace.title}」 (id: ${workspace.id}${workspace.current ? ', 含当前对话' : ''})`)
    if (workspace.sessions.length === 0) {
      lines.push('  （没有普通对话）')
      continue
    }
    for (const session of workspace.sessions) {
      const marks = [
        session.running ? '运行中' : '空闲',
        session.current ? '当前对话（不要问它自己）' : '可提问',
      ]
      lines.push(`  - ${session.sessionId} | ${session.title || '（未命名对话）'} | ${marks.join(' / ')}`)
    }
  }
  lines.push(`共 ${value.total} 个可提问对话。`)
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderAsk(value) {
  if (value.ok) {
    return [{ type: 'text', text: `对方对话的模型回答：\n\n${value.text || ''}` }]
  }
  let text = `未得到回答（${value.status}${value.code ? `/${value.code}` : ''}）：${value.message}`
  if (value.text) text += `\n\n对方未完成的文本：\n\n${value.text}`
  return [{ type: 'text', text }]
}

/* ------------------------------------------------------------------------- */
/* HTTP helpers                                                              */
/* ------------------------------------------------------------------------- */

function sendJson(response, status, payload) {
  if (!response || response.writableEnded || response.destroyed) return
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

async function readJsonBody(request, limit = 512 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  if (size === 0) return {}
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON object expected')
  return value
}

/**
 * Register the HTTP routes. Each route is scoped to this plugin's Cordis
 * injection scope, so disabling/uninstalling the bundle removes them.
 */
function registerWebRoutes(ctx) {
  ctx.inject(['webServer'], (hostCtx) => {
    const disposers = []
    disposers.push(hostCtx.webServer.register({
      kind: 'exact',
      path: LIST_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          response.writeHead(405, { allow: 'GET' })
          response.end()
          return
        }
        try {
          const url = new URL(request.url || '/', 'http://localhost')
          const current = url.searchParams.get('current') || undefined
          const snapshot = await listConversations(ctx, { currentSessionId: current })
          sendJson(response, 200, snapshot)
        } catch (error) {
          sendJson(response, 500, { ok: false, message: `读取对话列表失败：${errorMessage(error)}` })
        }
      },
    }))

    disposers.push(hostCtx.webServer.register({
      kind: 'exact',
      path: NEW_SESSION_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        let body
        try {
          body = await readJsonBody(request)
        } catch {
          sendJson(response, 400, { ok: false, status: 'rejected', code: 'bad_json', message: '请求体不是合法的 JSON 对象。' })
          return
        }
        try {
          const result = await createConversation(ctx, typeof body.workspaceId === 'string' ? body.workspaceId : '')
          sendJson(response, 200, result)
        } catch (error) {
          sendJson(response, 200, rejected('', 'create_failed', `新建对话失败：${errorMessage(error)}`))
        }
      },
    }))

    disposers.push(hostCtx.webServer.register({
      kind: 'exact',
      path: ASK_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        let body
        try {
          body = await readJsonBody(request)
        } catch {
          sendJson(response, 400, rejected('', 'bad_json', '请求体不是合法的 JSON 对象。'))
          return
        }
        const controller = new AbortController()
        const onClose = () => {
          if (!response.writableEnded) controller.abort()
        }
        response.on('close', onClose)
        try {
          const result = await askInConversation(ctx, {
            sessionId: body.sessionId,
            question: body.question,
            timeoutSeconds: body.timeoutSeconds,
            fromSessionId: body.fromSessionId,
            requestId: body.requestId,
            signal: controller.signal,
          })
          response.removeListener('close', onClose)
          sendJson(response, 200, result)
        } catch (error) {
          response.removeListener('close', onClose)
          sendJson(response, 200, {
            ok: false,
            status: 'error',
            code: 'internal_error',
            message: `提问过程出错：${errorMessage(error)}`,
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
          })
        }
      },
    }))

    return () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          /* ignore */
        }
      }
    }
  })
}

/* ------------------------------------------------------------------------- */
/* Plugin entry                                                              */
/* ------------------------------------------------------------------------- */

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'ask_list_conversations',
    description:
      'List DSH workspaces and their ordinary conversations (id, title, running state, and which one is the calling conversation). ' +
      'Call this first, then pass a chosen sessionId to ask_conversation. The calling conversation is marked 当前对话 — never ask it itself.',
    parameters: {},
    output: { schema: LIST_OUTPUT_SCHEMA, render: (_args, value) => renderList(value) },
    async execute(_args, exec) {
      const caller = exec && exec.agent ? exec.agent.id : undefined
      const signal = exec && exec.signal ? exec.signal : undefined
      try {
        return await listConversations(ctx, { currentSessionId: caller, signal })
      } catch (error) {
        if (signal && signal.aborted) throw error
        throw new Error(`ask_list_conversations 失败：${errorMessage(error)}`)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'ask_conversation',
    description:
      'Ask a question in another DSH conversation and wait for its model to answer. The question is delivered there as an ordinary user message without revealing who asked, ' +
      'and if that conversation is busy the question queues behind its current work. Returns the other model\'s reply text. ' +
      'The target must be an ordinary conversation id from ask_list_conversations; asking the calling conversation itself is rejected, as is any question that would close a loop of conversations waiting on each other. ' +
      'A timeout leaves the question in the target conversation; it does not withdraw it. Keep questions self-contained.',
    parameters: {
      sessionId: {
        type: 'string',
        required: true,
        description: 'Target conversation id from ask_list_conversations (not the calling conversation).',
      },
      question: {
        type: 'string',
        required: true,
        description: 'The question to ask. Write it as a self-contained ordinary user message; the target cannot see this conversation.',
      },
      timeoutSeconds: {
        type: 'number',
        description: 'Seconds to wait for the answer (5–600, default 120). A timeout does not remove the queued question.',
      },
    },
    output: { schema: ASK_OUTPUT_SCHEMA, render: (_args, value) => renderAsk(value) },
    async execute(args, exec) {
      const caller = exec && exec.agent ? exec.agent.id : undefined
      const signal = exec && exec.signal ? exec.signal : undefined
      return askInConversation(ctx, {
        sessionId: args.sessionId,
        question: args.question,
        timeoutSeconds: args.timeoutSeconds,
        fromSessionId: caller,
        signal,
      })
    },
  }))

  registerWebRoutes(ctx)
}
