// 0.9.36（DSH 0.4.0 适配）：
// 1. 放进主人聊天会话的插件背景备注 / 简报 / 小结统一包进 <system-reminder>…</system-reminder>，转义正文同名标签。
// 2. llm/stream 收尾兜底（仅给历史已被弄脏的老会话兜底，尽量简单、宁可漏也不伤正常回复）：
//    行首或紧跟独立 user / <system-reminder>、且逐字对上整条第一句才截；平常回复立发不暂存；
//    同轮截过一次后丢弃后续文本块（工具、用量照常过），块尾全文按同一判断核一遍。

const OPEN_TAG = '<system-reminder>'
const CLOSE_TAG = '</system-reminder>'
const USER_WORD = 'user'
const WORD_CHAR = /[A-Za-z0-9_]/
const INNER_TAG_RE = /<\/?system-reminder>/gi
const WRAPPED_RE = /^<system-reminder>\r?\n([\s\S]*)\r?\n<\/system-reminder>$/
const PLUGIN_SOURCE_KINDS = new Set(['fishbowl-town-context', 'fishbowl-town-ask'])

const MAX_SESSIONS = 64
const MAX_PER_SESSION = 24
const MIN_NEEDLE_LEN = 12
const MAX_FALLBACK_NEEDLE = 120

const escapeInnerTags = (text) => String(text).replace(INNER_TAG_RE, (m) => (m.startsWith('</') ? '＜/system-reminder＞' : '＜system-reminder＞'))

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
  return `${OPEN_TAG}\n${escapeInnerTags(unwrapSystemReminder(raw))}\n${CLOSE_TAG}`
}

function extractMessageTexts(messages) {
  if (!Array.isArray(messages)) return []
  const out = []
  for (const m of messages) {
    const src = m?.role === 'user' && m.source && typeof m.source === 'object' ? m.source : null
    if (!src || (!PLUGIN_SOURCE_KINDS.has(src.kind) && src.plugin !== 'fishbowl-town')) continue
    for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push(b.text)
    for (const sec of Array.isArray(src.sections) ? src.sections : []) if (typeof sec?.text === 'string' && sec.text.trim()) out.push(sec.text)
  }
  return out
}

/** 从插件实际注入该会话的原文提取整条第一句（到首个「。」为止，无静态词表）。 */
function buildNeedles(texts) {
  const seen = new Set()
  for (const raw of texts) {
    const firstLine = unwrapSystemReminder(raw).trim().split(/\r?\n/)[0].trim()
    if (firstLine.length < MIN_NEEDLE_LEN) continue
    const from = firstLine.startsWith('【') ? Math.max(0, firstLine.indexOf('】') + 1) : 0
    const end = firstLine.indexOf('。', from)
    const needle = end >= 0 ? firstLine.slice(0, end + 1) : firstLine.slice(0, MAX_FALLBACK_NEEDLE)
    if (needle.length >= MIN_NEEDLE_LEN) seen.add(needle)
  }
  return [...seen]
}

function prefixCI(str, idx, target) {
  const rem = str.length - idx
  for (let k = 0, len = Math.min(rem, target.length); k < len; k++) {
    if (str[idx + k].toLowerCase() !== target[k]) return 'none'
  }
  return rem >= target.length ? 'full' : 'prefix'
}

/** 判断 str[start..] 是否构成「行首或独立 user/<system-reminder> + 整条首句」：'match' | 'prefix' | 'none'。 */
function matchAt(str, start, prev, needles) {
  let idx = start
  const n = str.length
  let hasBoundary = prev === '' || prev === '\n' || prev === '\r'
  let sawUser = false
  let sawTag = false
  while (idx < n) {
    const ch = str[idx]
    if (ch === '\r' || ch === '\n') { idx++; hasBoundary = true; continue }
    if (ch === ' ' || ch === '\t') { if (!hasBoundary) return 'none'; idx++; continue }
    if (!sawUser && (ch === 'u' || ch === 'U')) {
      const before = idx > start ? str[idx - 1] : prev
      if (!before || !WORD_CHAR.test(before)) {
        const m = prefixCI(str, idx, USER_WORD)
        if (m === 'prefix') return 'prefix'
        if (m === 'full') {
          const after = idx + USER_WORD.length
          if (after < n && WORD_CHAR.test(str[after])) break
          idx = after
          if (idx < n && (str[idx] === ':' || str[idx] === '：')) idx++
          sawUser = true; hasBoundary = true; continue
        }
      }
    }
    if (!sawTag && ch === '<') {
      const m = prefixCI(str, idx, OPEN_TAG)
      if (m === 'prefix') return 'prefix'
      if (m === 'full') { idx += OPEN_TAG.length; sawTag = true; hasBoundary = true; continue }
    }
    break
  }
  if (idx === n) return 'prefix'
  if (!hasBoundary) return 'none'
  let maybe = false
  const rem = n - idx
  for (const needle of needles) {
    if (rem >= needle.length) { if (str.startsWith(needle, idx)) return 'match' }
    else if (needle.startsWith(str.slice(idx))) maybe = true
  }
  return maybe ? 'prefix' : 'none'
}

/** 扫描 buf，返回最早完整命中 cut 及最早仍可能接成命中的尾部暂存起点 hold（无则 -1）。 */
function scanBuf(buf, prevChar, needles) {
  let hold = -1
  for (let i = 0; i < buf.length; i++) {
    const r = matchAt(buf, i, i > 0 ? buf[i - 1] : prevChar, needles)
    if (r === 'match') return { cut: i, hold: -1 }
    if (r === 'prefix' && hold < 0) hold = i
  }
  return { cut: -1, hold }
}

/** 在 buf 中查找最早命中的插件注入原文位置；未命中返回 -1。 */
export function findInjectedCut(buf, needles, prevChar = '') {
  return buf && needles?.length ? scanBuf(buf, prevChar, needles).cut : -1
}

const isAsyncIterable = (v) => Boolean(v && typeof v[Symbol.asyncIterator] === 'function')

export function createEchoGuard({ log = null } = {}) {
  const bySession = new Map() // sid -> string[]

  function record(sid, text) {
    const id = String(sid || '')
    const plain = unwrapSystemReminder(String(text || '')).trim()
    if (!id || !plain) return
    const list = bySession.get(id) || []
    bySession.delete(id)
    if (bySession.size >= MAX_SESSIONS) bySession.delete(bySession.keys().next().value)
    bySession.set(id, list)
    if (!list.includes(plain)) { list.push(plain); if (list.length > MAX_PER_SESSION) list.shift() }
  }

  function needlesFor(sid, messages = []) {
    const mem = sid ? bySession.get(String(sid)) : null
    return buildNeedles([...(mem || []), ...extractMessageTexts(messages)])
  }

  async function* filterStream(inner, needles) {
    const source = isAsyncIterable(inner) ? inner : await inner
    if (!isAsyncIterable(source)) return

    const queue = [] // 未决文本块：{ index, startChunk, raw, emitted, buf, deltaLen, endChunk, startPrev }
    const openTruncated = new Map() // index -> emittedText
    let prevChar = ''
    let truncated = false

    const endChunkOf = (q, force) => (force || q.endChunk.block.text !== q.emitted
      ? { ...q.endChunk, block: { ...q.endChunk.block, text: q.emitted } }
      : q.endChunk)

    function* emitChars(count) {
      let left = count
      while (queue.length) {
        const q = queue[0]
        if (left > 0) {
          if (q.startChunk) { yield q.startChunk; q.startChunk = null }
          const take = Math.min(left, q.buf.length)
          if (take > 0) {
            const piece = q.buf.slice(0, take)
            const dTake = Math.min(take, q.deltaLen)
            q.buf = q.buf.slice(take); q.deltaLen -= dTake; q.emitted += piece; prevChar = piece[piece.length - 1]
            if (dTake > 0) yield { type: 'text-delta', index: q.index, text: piece.slice(0, dTake) }
            left -= take
          }
        }
        if (!q.buf && q.endChunk) {
          if (q.startChunk) { yield q.startChunk; q.startChunk = null }
          yield endChunkOf(q, false); queue.shift(); prevChar = '\n'
          continue
        }
        if (left <= 0) break
      }
    }

    function* cutAt(pos) {
      if (pos > 0) yield* emitChars(pos)
      truncated = true
      for (const q of queue) {
        q.buf = ''; q.deltaLen = 0
        if (q.startChunk) continue
        if (q.endChunk) yield endChunkOf(q, true)
        else openTruncated.set(q.index, q.emitted)
      }
      queue.length = 0
    }

    function* step() {
      const combined = queue.map((q) => q.buf).join('')
      if (!combined) { yield* emitChars(0); return }
      const { cut, hold } = scanBuf(combined, prevChar, needles)
      if (cut >= 0) { yield* cutAt(cut); return }
      const safe = hold < 0 ? combined.length : hold
      if (safe > 0) yield* emitChars(safe)
    }

    const flushAll = () => emitChars(queue.reduce((n, q) => n + q.buf.length, 0))
    const getBlock = (index, startChunk = null) => {
      let q = queue.find((x) => x.index === index && !x.endChunk)
      if (!q) { q = { index, startChunk, raw: '', emitted: '', buf: '', deltaLen: 0, endChunk: null, startPrev: queue.length ? '\n' : prevChar }; queue.push(q) }
      return q
    }

    for await (const chunk of source) {
      if (!chunk || typeof chunk !== 'object') { yield chunk; continue }
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'text') {
          if (truncated) continue
          if (queue.length === 0) { yield chunk; getBlock(chunk.index, null) } else getBlock(chunk.index, chunk)
          continue
        }
        if (!truncated) yield* flushAll()
        yield chunk; continue
      }
      if (chunk.type === 'text-delta') {
        if (truncated) continue
        const q = getBlock(chunk.index)
        if (typeof chunk.text === 'string' && chunk.text) { q.raw += chunk.text; q.buf += chunk.text; q.deltaLen += chunk.text.length; yield* step() }
        continue
      }
      if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        if (truncated) {
          if (openTruncated.has(chunk.index)) { yield { ...chunk, block: { ...chunk.block, text: openTruncated.get(chunk.index) } }; openTruncated.delete(chunk.index) }
          continue
        }
        const q = getBlock(chunk.index)
        const endText = typeof chunk.block.text === 'string' ? chunk.block.text : null
        if (endText !== null && endText !== q.raw) {
          if (endText.startsWith(q.raw)) { q.buf += endText.slice(q.raw.length); q.raw = endText; q.endChunk = chunk; yield* step() }
          else {
            const cut = findInjectedCut(endText, needles, q.startPrev)
            if (cut >= 0) {
              truncated = true
              for (const p of queue) if (p !== q && !p.startChunk && p.endChunk) yield endChunkOf(p, true)
              queue.length = 0
              yield { ...chunk, block: { ...chunk.block, text: endText.slice(0, cut) } }
            } else { q.buf = ''; q.deltaLen = 0; q.emitted = endText; q.endChunk = chunk; yield* flushAll() }
          }
        } else { q.endChunk = chunk; yield* step() }
        continue
      }
      if (chunk.type === 'finish') {
        if (!truncated) yield* flushAll()
        openTruncated.clear()
        if (truncated) { log?.info?.('回复末尾开始复述插件原文，已按注入原文截断（不显示、不进历史）'); const { replayState: _drop, ...clean } = chunk; yield clean }
        else yield chunk
        continue
      }
      yield chunk
    }
    if (!truncated) yield* flushAll()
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
