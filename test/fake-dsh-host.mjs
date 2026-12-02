// A small stand-in for the DSH host services the plugin touches, shaped after DSH 0.2.1-rc.5's typings
// (dsh-api-session-controller, dsh-workspace, dsh-agent-loop, dsh-system-prompt) and the session events community
// plugins read (user/message, assistant/message, turn/end). The "model" is a function the test supplies.
// webServer + connection follow dsh-client-connection: requestRejection() answers 401 | 403 | undefined.
import { EventEmitter } from 'node:events'

// 0.5.2: sessions also carry what the plugin's session guard reads in real DSH: session.header {id, cwd, agentPreset},
// session.seq + session.eventAt(seq) over the event log (user/message with its source, assistant/message with usage).
// The model may answer a string or { text, usage }. `hijack(request)` makes create() hand back another session id (a broken host).
// 0.9.23：sessionController.fork({sessionId}) like DSH 0.2.1-rc.3+: an independent copy of the history (isSeeded header, same cwd / preset / workspace).
// `noFork` drops the method (an older DSH), `forkFail` makes it throw. host.forks lists the sids it handed out.
export function createFakeHost({ model, latencyMs = 50, hijack = null, runtimeContext = null, noFork = false, forkFail = '' } = {}) {
  const listeners = new Map()
  const disposers = []
  const variables = new Map()
  const sessions = new Map() // sid -> { title, preset, workspaceId, messages: [], agent }
  const workspaces = []
  let seq = 0
  const forks = []
  const routes = new Map() // path -> handler (webServer.register kind 'exact')
  const prefixes = new Map() // path -> handler (kind 'prefix': matches p and p/<anything>)
  const commands = new Map() // ctx.commands.register (the owner's /town)
  const tools = new Map() // name -> definition (ctx.tools.register, raw definitions as dsh-tools accepts them)
  const fence = { rejection: undefined } // what connection.requestRejection answers

  function emit(name, ...args) {
    for (const fn of listeners.get(name) || []) fn(...args)
  }

  function makeSession(sid, s) {
    s.log = s.log || []
    return {
      id: sid,
      get header() { return { id: sid, cwd: s.cwd, agentPreset: s.preset, isSeeded: Boolean(s.seeded) } },
      get seq() { return s.log.length },
      eventAt(i) { return s.log[i] },
    }
  }

  /** Something lands in a session without the plugin seeing a live event (typed while the plugin was off, or old history). */
  function seed(sid, events) {
    const s = sessions.get(sid)
    for (const e of events) {
      if (e.role === 'user') { s.messages.push({ role: 'user', text: e.text }); s.log.push({ type: 'user/message', data: { id: 'seed-' + (++seq), role: 'user', content: [{ type: 'text', text: e.text }], source: e.source || { kind: 'user' } } }) }
      else { s.messages.push({ role: 'assistant', text: e.text }); s.log.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: e.text }] }, ...(e.usage ? { usage: e.usage } : {}) } }) }
    }
  }

  function makeAgent(sid) {
    const s = sessions.get(sid)
    let turn = 0
    const queue = []
    const agent = {
      id: sid,
      session: makeSession(sid, s),
      status: 'idle',
      denied: [], // tools masked for this agent (agent.ctx.tools.restrict)
      allowed: null, // 0.7.9: the allow-list (null = none set); restrictions intersect like DSH's
      // like DSH 0.2.1: restrict() throws on a name that is not a registered global tool (0.3.1 shipped a stale name and the mask failed)
      ctx: { tools: { restrict(filter) {
        for (const n of [...(filter.allow || []), ...(filter.deny || [])]) if (!tools.has(n)) throw new Error(`tools.restrict() names unknown global tool "${n}"`)
        agent.denied.push(...(filter.deny || []))
        if (filter.allow) agent.allowed = agent.allowed ? agent.allowed.filter((n) => filter.allow.includes(n)) : [...filter.allow]
        return () => {}
      } } },
      followup(message) {
        if (!message || message.role !== 'user' || !Array.isArray(message.content)) throw new Error('SessionFormatError')
        queue.push(message)
        if (agent.status !== 'running') pump()
      },
      cancelled: false,
    }
    async function pump() {
      while (queue.length) {
        const message = queue.shift()
        agent.status = 'running'
        agent.cancelled = false
        turn++
        const myTurn = turn
        s.messages.push({ role: 'user', text: message.content.map((b) => b.text).join('') })
        s.log.push({ type: 'user/message', data: message })
        emit('session/event', agent.session, { type: 'user/message', data: message }) // DSH 0.2.1 shape: the event data is the message itself
        // 0.9.1: real DSH (dsh-agent-loop step()) appends its runtime-context snapshot as ANOTHER user/message right after the
        // turn's message when the context changed (the town's own 「小镇近况」 section changes nearly every time)
        if (runtimeContext) {
          const ctxMsg = { id: 'ctx-' + (++seq), role: 'user', content: [{ type: 'text', text: runtimeContext(sid) }], source: { kind: 'runtime-context' } }
          s.log.push({ type: 'user/message', data: ctxMsg })
          emit('session/event', agent.session, { type: 'user/message', data: ctxMsg })
        }
        const system = renderSystem(s.preset)
        let text
        let usage = null
        try {
          text = await model({ system, history: s.messages.slice(), sessionId: sid, title: s.title, agent })
        } catch (error) {
          text = ''
          if (error && error.provider) agent.failWith = error.message
        }
        if (text && typeof text === 'object') { usage = text.usage || null; text = text.text || '' }
        s.requests = (s.requests || 0) + 1
        await new Promise((r) => setTimeout(r, latencyMs))
        if (agent.cancelled) {
          emit('session/event', agent.session, { type: 'turn/end', data: { turn: myTurn, reason: { kind: 'cancelled' } } })
        } else if (usage === null && text === '' && agent.failWith) {
          // 0.7.9: the provider refused the request (DSH ends the turn with an error reason, no reply)
          emit('session/event', agent.session, { type: 'turn/end', data: { turn: myTurn, reason: { kind: 'error', message: agent.failWith } } })
        } else {
          s.messages.push({ role: 'assistant', text })
          const data = { turn: myTurn, message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(usage ? { usage } : {}) }
          s.log.push({ type: 'assistant/message', data })
          emit('session/event', agent.session, { type: 'assistant/message', data })
          emit('session/event', agent.session, { type: 'turn/end', data: { turn: myTurn, reason: { kind: 'completed' } } })
        }
        agent.status = 'idle'
      }
    }
    return agent
  }

  function renderSystem(preset) {
    if (preset === 'fishbowl-town') {
      const fn = variables.get('fishbowl_town_persona')
      return fn ? fn({}) : ''
    }
    return 'You are DSH, a coding assistant.'
  }

  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(fn)
      const off = () => listeners.get(name)?.delete(fn)
      disposers.push(off)
      return off
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    get(name) { return ctx[name] },
    agents: { get: (sid) => sessions.get(sid)?.agent },
    systemPrompt: {
      variable(name, fn) { variables.set(name, fn); return () => variables.delete(name) },
    },
    // 0.9.13: like dsh-workspace 0.2.1-rc.5 / 0.2.2-rc.5: create() puts the new workspace FIRST in the durable order (list() = that order),
    // insertBefore(id, beforeId?) moves one, a registry-global pin set (newest first) that archiving drops, pinSession refuses an
    // archived or unknown session, unpinSession is idempotent. `noPins` / `noOrder` drop those methods (an older DSH).
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      list: () => workspaces.slice(),
      async create(path, title) { const w = { id: 'ws' + (seq++), path, title }; workspaces.unshift(w); return w },
      async archiveSession(sid) {
        const reg = ctx.workspaceRegistry
        if (reg.archivedSessionIds.includes(sid)) return
        if (reg.activeSessions?.has(sid)) throw Object.assign(new Error(`session ${sid} is active`), { name: 'WorkspaceActiveSessionError' })
        reg.archivedSessionIds.push(sid)
        reg.pinnedSessionIds = reg.pinnedSessionIds.filter((x) => x !== sid)
      },
      async insertBefore(id, beforeId) {
        const at0 = workspaces.findIndex((w) => w.id === id)
        if (at0 < 0 || (beforeId !== undefined && !workspaces.some((w) => w.id === beforeId))) throw new Error('WorkspaceOrderInvalidError')
        if (beforeId === id) return workspaces.map((w) => w.id)
        const [w] = workspaces.splice(at0, 1)
        const at = beforeId === undefined ? workspaces.length : workspaces.findIndex((x) => x.id === beforeId)
        workspaces.splice(at, 0, w)
        return workspaces.map((x) => x.id)
      },
      async pinSession(sid) {
        const reg = ctx.workspaceRegistry
        if (reg.pinnedSessionIds.includes(sid)) return
        if (reg.archivedSessionIds.includes(sid)) throw Object.assign(new Error(`session ${sid} is archived`), { name: 'WorkspaceArchivedSessionPinError' })
        if (!sessions.has(sid)) throw Object.assign(new Error(`unknown session ${sid}`), { name: 'WorkspaceUnknownSessionError' })
        reg.pinnedSessionIds = [sid, ...reg.pinnedSessionIds]
      },
      async unpinSession(sid) { const reg = ctx.workspaceRegistry; reg.pinnedSessionIds = reg.pinnedSessionIds.filter((x) => x !== sid) },
    },
    webServer: {
      register(r) {
        const table = r.kind === 'prefix' ? prefixes : routes
        table.set(r.path, r.handler)
        return () => table.delete(r.path)
      },
    },
    connection: { requestRejection: () => fence.rejection },
    commands: { register(def) { commands.set(def.name, def); return () => commands.delete(def.name) } },
    tools: {
      register(def) {
        if (!def || typeof def.name !== 'string' || typeof def.execute !== 'function' || typeof def.output?.render !== 'function') throw new TypeError('bad tool')
        if (tools.has(def.name)) throw new Error('duplicate tool ' + def.name)
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    sessionController: {
      async create(request) {
        const { workspaceId, agentPreset } = request
        const other = hijack ? hijack(request) : null
        if (other && sessions.has(other)) return { sessionId: other, agentPreset }
        const sid = 'session-' + (++seq) + '-' + Math.random().toString(16).slice(2, 10)
        const ws = workspaces.find((w) => w.id === workspaceId)
        sessions.set(sid, { title: '', preset: agentPreset, workspaceId, cwd: ws ? ws.path : 'C:/Users/owner/workspace', messages: [] })
        sessions.get(sid).agent = makeAgent(sid)
        return { sessionId: sid, agentPreset }
      },
      async list() {
        return { items: [...sessions.entries()].map(([sid, s]) => ({ sessionId: sid, updatedAt: s.updatedAt || 0, blank: !s.messages.length, running: false, agentAvailable: true, projections: { kind: 'cached', asOfSeq: 0, values: { title: s.title } } })) }
      },
      async rename({ sessionId, title }) { sessions.get(sessionId).title = title; return { title, seq: 0 } },
      async resolveAgent(sid) { const s = sessions.get(sid); return s ? { agent: s.agent } : { error: { message: 'not found' } } },
      cancel({ sessionId }) { const s = sessions.get(sessionId); if (s) s.agent.cancelled = true; return { accepted: true } },
      ...(noFork ? {} : {
        async fork({ sessionId }) {
          const src = sessions.get(sessionId)
          if (!src) throw new Error('fork: unknown session')
          if (forkFail) throw new Error(forkFail)
          const sid = 'session-fork-' + (++seq) + '-' + Math.random().toString(16).slice(2, 10)
          sessions.set(sid, { title: src.title, preset: src.preset, workspaceId: src.workspaceId, cwd: src.cwd, messages: src.messages.slice(), log: src.log.slice(), seeded: true })
          sessions.get(sid).agent = makeAgent(sid)
          forks.push(sid)
          return { sessionId: sid }
        },
      }),
    },
  }

  /** One HTTP request to a route the plugin registered, the way DSH's web server hands it over. */
  async function http(path, { method = 'GET', body, headers = {} } = {}) {
    const pathname = path.split('?')[0]
    let handler = routes.get(pathname)
    if (!handler) { // longest prefix wins (DSH's webServer: p and p/<anything>)
      const hit = [...prefixes.keys()].filter((p) => pathname === p || pathname.startsWith(p + '/')).sort((a, b) => b.length - a.length)[0]
      handler = hit ? prefixes.get(hit) : undefined
    }
    if (!handler) return { status: 404, json: null }
    const req = new EventEmitter()
    req.method = method
    req.url = path
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', ...headers }
    req.destroy = () => {}
    let out = Buffer.alloc(0)
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v }, end(x) { out = Buffer.isBuffer(x) || x instanceof Uint8Array ? Buffer.from(x) : Buffer.from(String(x ?? '')) } }
    setImmediate(() => {
      if (body !== undefined) req.emit('data', typeof body === 'string' ? body : JSON.stringify(body))
      req.emit('end')
    })
    await handler(req, res)
    const isJson = /json/.test(String(res.headers['content-type'] || ''))
    return { status: res.statusCode, json: isJson && out.length ? JSON.parse(out.toString('utf8')) : null, buffer: out, headers: res.headers }
  }

  /** The owner types a slash command (e.g. runCommand('town', 'status')) -> the handler's result. */
  async function runCommand(name, rawInput = '', { sessionId } = {}) {
    const def = commands.get(name)
    if (!def) throw new Error('no command ' + name)
    return def.handler({ rawInput, ...(sessionId ? { agent: sessions.get(sessionId)?.agent } : {}) })
  }

  /** The model calls one of the tools the plugin registered (in a chat session of the owner's). */
  async function callTool(name, args = {}, { sessionId } = {}) {
    const def = tools.get(name)
    if (!def) throw new Error('no tool ' + name)
    const agent = sessionId ? sessions.get(sessionId)?.agent : undefined
    const value = await def.execute(args, { callId: 'call-' + (++seq), name, arguments: args, agent, signal: new AbortController().signal })
    return def.output.render(args, value).map((p) => p.text).join('')
  }

  /** The owner's own chat with her (an ordinary session, default preset): say() types a line and waits for her reply. */
  async function ownerChat(title) {
    const sid = 'session-owner-' + (++seq) + '-' + Math.random().toString(16).slice(2, 10)
    sessions.set(sid, { title, preset: 'default', workspaceId: 'ws-owner', cwd: 'C:/Users/owner/workspace', messages: [] })
    sessions.get(sid).agent = makeAgent(sid)
    return {
      sid,
      say(text) {
        const s = sessions.get(sid)
        s.updatedAt = Date.now()
        const before = s.messages.length
        s.agent.followup({ id: 'm' + (++seq), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-' + seq } }) // (typed in DSH: real DSH stamps rpcId)
        return new Promise((resolve) => { const t = setInterval(() => { if (s.messages.length >= before + 2 && s.agent.status === 'idle') { clearInterval(t); resolve(s.messages[s.messages.length - 1].text) } }, 20) })
      },
    }
  }

  return {
    ctx,
    sessions,
    fence,
    ownerChat,
    seed,
    forks,
    tools,
    callTool,
    runCommand,
    http,
    async dispose() { for (const d of disposers.reverse()) await d() },
  }
}
