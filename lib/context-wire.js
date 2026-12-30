// 0.9.36（DSH 0.4.0 适配）：
// 1. 放进主人聊天会话的插件背景备注 / 简报 / 小结统一包进 <system-reminder>…</system-reminder>，
//    与 DSH 0.3.0-rc.3 / 0.4.0 的内置上下文（runtime-context / time-context / latest-reminder）格式一致，
//    并转义正文里可能夹带的标签，避免模型在边界处续写下一轮提示。
// 2. 在 DSH 的 llm/stream 通道上加一道收尾：按插件自己放进该会话的原文逐字比对（不按静态词表），
//    若模型回复末尾开始复述插件放进去的原文，从原文开头（含紧挨着的残留 user / <system-reminder> 前缀）起截断，
//    使其既不展示给主人也不落入会话历史。

const OPEN_TAG = '<system-reminder>'
const CLOSE_TAG = '</system-reminder>'
const INNER_TAG_RE = /<\/?system-reminder>/gi
const WRAPPED_RE = /^<system-reminder>\r?\n([\s\S]*)\r?\n<\/system-reminder>$/

const MAX_SESSIONS = 64
const MAX_PER_SESSION = 24
const MIN_NEEDLE_LEN = 12
const FULL_NEEDLE_LEN = 20
const SHORT_NEEDLE_LEN = 14
const GLUE_HOLD = 48

const PLUGIN_SOURCE_KINDS = new Set(['fishbowl-town-context', 'fishbowl-town-ask'])

function escapeInnerTags(text) {
  return String(text).replace(INNER_TAG_RE, (m) => (m.startsWith('</') ? '＜/system-reminder＞' : '＜system-reminder＞'))
}

/** 拆掉最外层的 <system-reminder> 包裹，拿回原文。 */
export function unwrapSystemReminder(text) {
  const s = String(text ?? '')
  const m = WRAPPED_RE.exec(s)
  return m ? m[1] : s
}

/** 把插件放进主人聊天的文本按 DSH 0.3.0-rc.3 / 0.4.0 约定包进 <system-reminder>…</system-reminder>。 */
export function wrapSystemReminder(text) {
  const raw = String(text ?? '')
  if (!raw.trim()) return ''
  const inner = unwrapSystemReminder(raw)
  return `${OPEN_TAG}\n${escapeInnerTags(inner)}\n${CLOSE_TAG}`
}

function isPluginInjectedMessage(msg) {
  if (!msg || msg.role !== 'user') return false
  const src = msg.source
  if (!src || typeof src !== 'object') return false
  return PLUGIN_SOURCE_KINDS.has(src.kind) || src.plugin === 'fishbowl-town'
}

function extractMessageTexts(messages) {
  if (!Array.isArray(messages)) return []
  const out = []
  for (const m of messages) {
    if (!isPluginInjectedMessage(m)) continue
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push(b.text)
      }
    }
    if (Array.isArray(m.source?.sections)) {
      for (const sec of m.source.sections) {
        if (sec && typeof sec.text === 'string' && sec.text.trim()) out.push(sec.text)
      }
    }
  }
  return out
}

/** 从插件实际注入该会话的原文派生逐字比对锚点（无静态词表）。 */
function buildNeedles(texts) {
  const seen = new Set()
  const out = []
  for (const raw of texts) {
    const body = unwrapSystemReminder(raw).trim()
    if (!body) continue
    const firstLine = body.split(/\r?\n/)[0].trim()
    if (firstLine.length < MIN_NEEDLE_LEN) continue
    const full = firstLine.slice(0, Math.min(firstLine.length, FULL_NEEDLE_LEN))
    let short = firstLine.slice(0, Math.min(firstLine.length, SHORT_NEEDLE_LEN))
    if (firstLine.startsWith('【')) {
      const close = firstLine.indexOf('】')
      if (close >= 6 && close <= 18) short = firstLine.slice(0, close + 1)
    }
    const key = `${full}\0${short}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ full, short })
  }
  return out
}

/**
 * 检查紧挨在命中位置前的残留前缀（空白、孤立的 user/User/USER、以及 <system-reminder> 标签）。
 * 返回 { start, hasMarker }：start 为截断起点，hasMarker 为是否包含 user 或 <system-reminder> 标记。
 */
function rewindGlue(buf, pos) {
  let idx = pos
  let hasMarker = false
  // 先回退紧邻的空白与 <system-reminder>
  while (idx > 0) {
    const head = buf.slice(0, idx)
    const mTag = /(?:[ \t\r\n]*<system-reminder>[ \t\r\n]*)$/i.exec(head)
    if (mTag) {
      idx -= mTag[0].length
      hasMarker = true
      continue
    }
    const mWs = /[ \t\r\n]+$/.exec(head)
    if (mWs) {
      idx -= mWs[0].length
      continue
    }
    // 回退紧邻的孤立 role 词（如 \nuser、user:、User\n），要求前面不是英文字母/数字/下划线
    const mUser = /(?:^|[^A-Za-z0-9_])(user(?:[：: \t\r\n]*)?)$/i.exec(head)
    if (mUser) {
      idx -= mUser[1].length
      hasMarker = true
      continue
    }
    break
  }
  return { start: idx, hasMarker }
}

/** 在 buf 中查找最早命中的插件注入原文位置（已回退紧邻的 user / <system-reminder> 残留）；未命中返回 -1。 */
export function findInjectedCut(buf, needles) {
  if (!buf || !needles || !needles.length) return -1
  let best = -1
  for (const { full, short } of needles) {
    // 1. 较长原文（最高 20 字）任意位置逐字命中
    const atFull = buf.indexOf(full)
    if (atFull >= 0) {
      const { start } = rewindGlue(buf, atFull)
      if (best < 0 || start < best) best = start
    }
    // 2. 较短原文开头（约 14 字）仅在紧跟 user / <system-reminder> 标记时命中，避免误伤正常提及
    if (short && short !== full) {
      let from = 0
      while (from < buf.length) {
        const atShort = buf.indexOf(short, from)
        if (atShort < 0) break
        const { start, hasMarker } = rewindGlue(buf, atShort)
        if (hasMarker && (best < 0 || start < best)) best = start
        from = atShort + 1
      }
    }
  }
  return best
}

function isAsyncIterable(v) {
  return Boolean(v && typeof v[Symbol.asyncIterator] === 'function')
}

export function createEchoGuard({ log = null } = {}) {
  const bySession = new Map() // sid -> string[]

  function record(sid, text) {
    const id = String(sid || '')
    const raw = String(text || '').trim()
    if (!id || !raw) return
    let list = bySession.get(id)
    if (!list) {
      if (bySession.size >= MAX_SESSIONS) bySession.delete(bySession.keys().next().value)
      list = []
      bySession.set(id, list)
    } else {
      // 刷新 LRU 顺序
      bySession.delete(id)
      bySession.set(id, list)
    }
    const plain = unwrapSystemReminder(raw).trim()
    if (!plain || list.includes(plain)) return
    list.push(plain)
    if (list.length > MAX_PER_SESSION) list.shift()
  }

  function needlesFor(sid, messages = []) {
    const id = String(sid || '')
    const texts = []
    const mem = id ? bySession.get(id) : null
    if (mem && mem.length) texts.push(...mem)
    const fromHistory = extractMessageTexts(messages)
    if (fromHistory.length) texts.push(...fromHistory)
    return buildNeedles(texts)
  }

  async function* filterStream(inner, needles) {
    const maxLen = needles.reduce((m, n) => Math.max(m, n.full.length, n.short.length), 0)
    const hold = maxLen + GLUE_HOLD
    const blocks = new Map() // index -> { buf, emitted, sawDelta, truncated, ended }
    let anyTruncated = false

    const ensure = (index) => {
      let st = blocks.get(index)
      if (!st) {
        st = { buf: '', emitted: '', sawDelta: false, truncated: false, ended: false }
        blocks.set(index, st)
      }
      return st
    }

    const flush = (st, index, final = false) => {
      const out = []
      if (st.truncated) { st.buf = ''; return out }
      const cut = findInjectedCut(st.buf, needles)
      if (cut >= 0) {
        const clean = st.buf.slice(0, cut)
        if (clean) {
          out.push({ type: 'text-delta', index, text: clean })
          st.emitted += clean
        }
        st.buf = ''
        st.truncated = true
        anyTruncated = true
        return out
      }
      if (final) {
        if (st.buf) {
          out.push({ type: 'text-delta', index, text: st.buf })
          st.emitted += st.buf
          st.buf = ''
        }
        return out
      }
      if (st.buf.length > hold) {
        const safe = st.buf.slice(0, st.buf.length - hold)
        out.push({ type: 'text-delta', index, text: safe })
        st.emitted += safe
        st.buf = st.buf.slice(safe.length)
      }
      return out
    }

    const source = isAsyncIterable(inner) ? inner : await inner
    if (!isAsyncIterable(source)) return

    for await (const chunk of source) {
      if (!chunk || typeof chunk !== 'object') { yield chunk; continue }
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'text') ensure(chunk.index)
        yield chunk
        continue
      }
      if (chunk.type === 'text-delta') {
        const st = ensure(chunk.index)
        st.sawDelta = true
        if (!st.truncated && typeof chunk.text === 'string' && chunk.text) {
          st.buf += chunk.text
          for (const c of flush(st, chunk.index, false)) yield c
        }
        continue
      }
      if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text') {
        const st = ensure(chunk.index)
        if (!st.sawDelta && !st.truncated && typeof chunk.block.text === 'string') {
          const raw = chunk.block.text
          const cut = findInjectedCut(raw, needles)
          if (cut >= 0) {
            st.emitted = raw.slice(0, cut)
            st.truncated = true
            anyTruncated = true
          } else {
            st.emitted = raw
          }
          st.buf = ''
        } else {
          for (const c of flush(st, chunk.index, true)) yield c
        }
        st.ended = true
        yield st.truncated ? { ...chunk, block: { ...chunk.block, text: st.emitted } } : chunk
        continue
      }
      if (chunk.type === 'finish') {
        for (const [idx, st] of blocks) {
          if (!st.ended && st.buf) {
            for (const c of flush(st, idx, true)) yield c
            st.ended = true
          }
        }
        if (anyTruncated) {
          log?.info?.('回复末尾开始复述插件原文，已按注入原文截断（不显示、不进历史）')
          const { replayState: _drop, ...cleanFinish } = chunk
          yield cleanFinish
        } else {
          yield chunk
        }
        continue
      }
      yield chunk
    }
    for (const [idx, st] of blocks) {
      if (!st.ended && st.buf) {
        for (const c of flush(st, idx, true)) yield c
        st.ended = true
      }
    }
  }

  function attach(ctx) {
    if (typeof ctx?.on !== 'function') return
    return ctx.on('llm/stream', (options, next) => {
      const needles = needlesFor(options?.sessionId, options?.messages)
      if (!needles.length) return next()
      const inner = next()
      if (!inner) return inner
      if (isAsyncIterable(inner)) return filterStream(inner, needles)
      if (typeof inner.then === 'function') return inner.then((s) => (isAsyncIterable(s) ? filterStream(s, needles) : s))
      return inner
    })
  }

  return { record, needlesFor, filterStream, attach }
}
