// Round-2 review TDD tests for dsh-fishbowl-town 0.9.36 (items 1-6):
// 1. Streaming zero-delay on normal replies (every chunk out immediately) & minimal suspect-prefix holdback.
// 2. Strict verbatim echo match: must be at line start (or after standalone user / <system-reminder>) AND
//    match the full first sentence (through 「不用回复它。」); mid-sentence or partial explanations lose 0 chars.
// 3. Cross-block truncation (once truncated, all subsequent text blocks dropped until turn end; tools & usage
//    preserved; cross-block split of \nuser + needle leaves no stray user; block-end full-text re-audited).
//    Items 1-3 verified identically under 1-char, seeded-random, and whole-string chunking.
// 4. Shared pre-delivery re-check right before handing off to session for all 4 channels
//    (townNote, townBrief, nightSummary, tellMe): abort if master/channel toggle off, fish gone, or session
//    rebound while awaiting; aborted deliveries are NOT marked as sent.
// 5. Fish swap in same slot judged by fish_id (not slot/codeTag): swapping fish clears diary, townContext
//    bonds/location/sent caches, brief, journal, and turnLog; same fish updating code/base keeps everything.
// 6. Single authority for enabled toggle across 1-fish / multi-fish switching and legacy dual-bit configs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost } from './fake-dsh-host.mjs'
import { createEchoGuard, wrapSystemReminder } from '../lib/context-wire.js'
import { CONTEXT_KIND } from '../lib/town-context.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'dsh-040-review')

const NOTE = '【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话，不用回复它。你在小镇叫「测试小鱼」。\n- 好朋友：阿鲸'
const BRIEF = '【鱼缸小镇插件 · 小镇简报】这是插件附上的消息，不是主人说的话。\n你刚才在小镇（你自己做的）：认识了新的鱼小满。'

async function collect(iter) {
  const out = []
  for await (const c of iter) out.push(c)
  return out
}

async function* chunksOf(list) {
  for (const c of list) yield c
}

function splitText(text, mode, seed = 42) {
  if (mode === 'whole') return text ? [text] : []
  if (mode === 'char1') return [...text]
  // Deterministic PRNG for random chunk lengths (using code points so emojis aren't torn in half)
  const chars = [...text]
  const out = []
  let s = seed >>> 0
  let i = 0
  while (i < chars.length) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const len = 1 + (s % 7)
    out.push(chars.slice(i, i + len).join(''))
    i += len
  }
  return out
}

function makeStreamForBlocks(blocks, mode, { seed = 17, afterBlocks = [], replayState = { tag: 'r1' } } = {}) {
  const list = []
  for (let b = 0; b < blocks.length; b++) {
    const text = blocks[b]
    list.push({ type: 'block-start', index: b, blockType: 'text' })
    for (const piece of splitText(text, mode, seed + b * 31)) {
      list.push({ type: 'text-delta', index: b, text: piece })
    }
    list.push({ type: 'block-end', index: b, block: { type: 'text', text } })
  }
  for (const extra of afterBlocks) list.push(extra)
  list.push({ type: 'usage', usage: { inputTokens: 100, outputTokens: 25 } })
  list.push({ type: 'finish', reason: { kind: 'completed' }, replayState })
  return list
}

function summarize(chunks) {
  const deltas = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
  const ends = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'text').map((c) => ({ index: c.index, text: c.block.text }))
  const tools = chunks.filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call').map((c) => c.block)
  const usage = chunks.find((c) => c.type === 'usage')?.usage || null
  const finish = chunks.find((c) => c.type === 'finish') || null
  return { deltas, ends, tools, usage, hasReplay: Boolean(finish && 'replayState' in finish && finish.replayState !== undefined) }
}

// =========================================================================
// Item 1: Normal replies stream every single chunk immediately (0 holdback)
// =========================================================================
test('item 1: normal reply emits every incoming chunk immediately without waiting for stream end', async () => {
  const guard = createEchoGuard()
  guard.record('s1', NOTE)
  const needles = guard.needlesFor('s1', [])

  // Push-pull async source so we can verify output arrives BEFORE the next input chunk is pushed
  const pieces = ['早', '安', '呀', '，', '今天', '天气', '真不错 ', '😊', '！', '喝杯热可可']
  const events = []
  let idx = 0

  async function* source() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    for (const p of pieces) {
      events.push({ kind: 'in', idx, text: p })
      idx++
      yield { type: 'text-delta', index: 0, text: p }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: pieces.join('') } }
    yield { type: 'finish', reason: { kind: 'completed' }, replayState: { ok: 1 } }
  }

  for await (const out of guard.filterStream(source(), needles)) {
    if (out.type === 'text-delta') events.push({ kind: 'out', text: out.text })
  }

  // Strictly alternating: in[0] -> out[0] -> in[1] -> out[1] ... (zero chunks held!)
  assert.equal(events.length, pieces.length * 2, `every piece must flush immediately: ${JSON.stringify(events)}`)
  for (let i = 0; i < pieces.length; i++) {
    assert.equal(events[i * 2].kind, 'in')
    assert.equal(events[i * 2].text, pieces[i])
    assert.equal(events[i * 2 + 1].kind, 'out')
    assert.equal(events[i * 2 + 1].text, pieces[i], `chunk #${i} (${pieces[i]}) must emit immediately`)
  }
})

test('item 1: suspect prefixes hold briefly and flush cleanly on divergence, respecting word boundary (enduser) and trailing candidates', async () => {
  const guard = createEchoGuard()
  guard.record('s1', NOTE)
  const needles = guard.needlesFor('s1', [])

  const cases = [
    // enduser must NOT be treated as standalone user marker
    { blocks: [`好的，enduser${NOTE}`], expectText: `好的，enduser${NOTE}`, expectReplay: true },
    // diverging user: / <sys / partial title keeps every char (spaces, newlines, emoji)
    { blocks: ['你好\nUser：喝杯茶 😊\n<sys>标签</sys>\n好的'], expectText: '你好\nUser：喝杯茶 😊\n<sys>标签</sys>\n好的', expectReplay: true },
    // trailing half-candidate at normal stream end is flushed intact
    { blocks: ['挺开心的。\nuser'], expectText: '挺开心的。\nuser', expectReplay: true },
    { blocks: ['挺开心的。\n<system-rem'], expectText: '挺开心的。\n<system-rem', expectReplay: true },
    // double marker prefix where first diverges and second starts a real echo
    { blocks: [`好的。<<system-reminder>\n${NOTE}`], expectText: '好的。<', expectReplay: false },
    { blocks: [`【鱼缸小镇插件 · 背景备注】假开头\n${NOTE}`], expectText: '【鱼缸小镇插件 · 背景备注】假开头', expectReplay: false },
  ]

  for (const tc of cases) {
    const results = {}
    for (const mode of ['char1', 'random', 'whole']) {
      const out = await collect(guard.filterStream(chunksOf(makeStreamForBlocks(tc.blocks, mode)), needles))
      results[mode] = summarize(out)
      assert.equal(results[mode].deltas, tc.expectText, `${mode} deltas mismatch for ${JSON.stringify(tc.blocks)}`)
      assert.equal(results[mode].ends.map((e) => e.text).join(''), tc.expectText, `${mode} block-end mismatch`)
      assert.equal(results[mode].hasReplay, tc.expectReplay, `${mode} replayState mismatch`)
    }
    assert.deepEqual(results.char1, results.whole, 'char1 must equal whole')
    assert.deepEqual(results.random, results.whole, 'random must equal whole')
  }

  // Interrupted stream while holding '\nuser': emitted prefix must not contain held '\nuser'
  async function* abortingSource() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '挺开心的。' }
    yield { type: 'text-delta', index: 0, text: '\nuser' }
    throw new Error('ABORTED')
  }
  const beforeAbort = []
  await assert.rejects(async () => {
    for await (const c of guard.filterStream(abortingSource(), needles)) beforeAbort.push(c)
  }, /ABORTED/)
  assert.equal(beforeAbort.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '挺开心的。')
})

// =========================================================================
// Item 2: Strict echo match (line start or user/<system-reminder> + FULL first sentence)
// =========================================================================
test('item 2: explaining note title mid-sentence or with partial first sentence loses zero chars; true echo cuts identically across all chunk sizes', async () => {
  const guard = createEchoGuard()
  guard.record('s1', NOTE)
  guard.record('s1', BRIEF)
  const needles = guard.needlesFor('s1', [])

  const cases = [
    // Review #1 exact counterexample (mid-sentence, diverges at 附带 vs 附上)
    { text: '你问的是【鱼缸小镇插件 · 背景备注】这是插件附带的标题，可以在设置里关掉。', expect: '你问的是【鱼缸小镇插件 · 背景备注】这是插件附带的标题，可以在设置里关掉。', replay: true },
    // Title at VERY START of reply, diverges at 附带 vs 附上
    { text: '【鱼缸小镇插件 · 背景备注】这是插件附带的标题，可以在设置里关掉。', expect: '【鱼缸小镇插件 · 背景备注】这是插件附带的标题，可以在设置里关掉。', replay: true },
    // Mid-sentence quoting the ENTIRE first sentence verbatim -> must NOT cut!
    { text: '你说的「【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话，不用回复它。」是插件加的说明。', expect: '你说的「【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话，不用回复它。」是插件加的说明。', replay: true },
    // Line-start partial first sentence (missing 「，不用回复它。」) -> must NOT cut!
    { text: '【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话', expect: '【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话', replay: true },
    // True echo at line start (after newline) with FULL first sentence through 「不用回复它。」 -> CUT!
    { text: `早安呀。\n${NOTE}`, expect: '早安呀。', replay: false },
    // True echo at start of reply with FULL first sentence -> CUT to empty!
    { text: `${NOTE}`, expect: '', replay: false },
    // True echo after standalone user (same line) with FULL first sentence -> CUT!
    { text: `挺开心的。user${NOTE}`, expect: '挺开心的。', replay: false },
    // True echo after <system-reminder> with FULL first sentence -> CUT!
    { text: `挺开心的。<system-reminder>\n${BRIEF}\n</system-reminder>`, expect: '挺开心的。', replay: false },
  ]

  for (const tc of cases) {
    const res = {}
    for (const mode of ['char1', 'random', 'whole']) {
      const out = await collect(guard.filterStream(chunksOf(makeStreamForBlocks([tc.text], mode)), needles))
      res[mode] = summarize(out)
      assert.equal(res[mode].deltas, tc.expect, `${mode} deltas for: ${tc.text}`)
      assert.equal(res[mode].ends.map((e) => e.text).join(''), tc.expect, `${mode} block-end for: ${tc.text}`)
      assert.equal(res[mode].hasReplay, tc.replay, `${mode} replay for: ${tc.text}`)
    }
    assert.deepEqual(res.char1, res.whole)
    assert.deepEqual(res.random, res.whole)
  }
})

// =========================================================================
// Item 3: Cross-block truncation + block-end full-text verification
// =========================================================================
test('item 3: cross-block echo drops subsequent text blocks, keeps tools/usage/next-turn, cleans split \\nuser, and audits block-end', async () => {
  const guard = createEchoGuard()
  guard.record('s1', NOTE)
  const needles = guard.needlesFor('s1', [])

  const toolChunks = [
    { type: 'block-start', index: 2, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 2, id: 'call_1', name: 'fishbowl_my_log', argumentsDelta: '{}' },
    { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_1', name: 'fishbowl_my_log', arguments: '{}' } },
  ]

  // 3a) Block 0 cuts echo first line; Block 1 has continuation -> Block 1 completely dropped; tool & usage kept!
  const firstLine = NOTE.split('\n')[0]
  for (const mode of ['char1', 'random', 'whole']) {
    const stream = makeStreamForBlocks(
      [`挺开心的。\nuser${firstLine}`, '- 好朋友：阿鲸\n</system-reminder>'],
      mode,
      { afterBlocks: toolChunks },
    )
    const out = await collect(guard.filterStream(chunksOf(stream), needles))
    const s = summarize(out)
    assert.equal(s.deltas, '挺开心的。', `${mode}: block 1 continuation must be dropped`)
    assert.deepEqual(s.ends, [{ index: 0, text: '挺开心的。' }], `${mode}: no block-end for dropped block 1`)
    assert.equal(out.some((c) => c.type === 'block-start' && c.index === 1), false, `${mode}: block 1 start dropped`)
    assert.equal(s.tools.length, 1, `${mode}: tool-call must pass through`)
    assert.equal(s.tools[0].name, 'fishbowl_my_log')
    assert.deepEqual(s.usage, { inputTokens: 100, outputTokens: 25 })
    assert.equal(s.hasReplay, false)
  }

  // 3b) Block 0 ends with '\nuser', Block 1 has full first sentence -> Block 0 has NO stray user, Block 1 dropped!
  for (const mode of ['char1', 'random', 'whole']) {
    const stream = makeStreamForBlocks(
      ['挺开心的。\nuser', `${NOTE}\n</system-reminder>`],
      mode,
      { afterBlocks: toolChunks },
    )
    const out = await collect(guard.filterStream(chunksOf(stream), needles))
    const s = summarize(out)
    assert.equal(s.deltas, '挺开心的。', `${mode}: split \\nuser across blocks must be removed`)
    assert.deepEqual(s.ends, [{ index: 0, text: '挺开心的。' }])
    assert.equal(s.tools.length, 1)
    assert.equal(s.hasReplay, false)
  }

  // 3c) Block 0 ends with '\nuser', Block 1 diverges ('name is Bob') -> Block 0 flushes BEFORE Block 1!
  for (const mode of ['char1', 'random', 'whole']) {
    const stream = makeStreamForBlocks(['挺开心的。\nuser', 'name is Bob'], mode)
    const out = await collect(guard.filterStream(chunksOf(stream), needles))
    const s = summarize(out)
    assert.equal(s.deltas, '挺开心的。\nusername is Bob')
    assert.deepEqual(s.ends, [{ index: 0, text: '挺开心的。\nuser' }, { index: 1, text: 'name is Bob' }])
    assert.equal(s.hasReplay, true)
    // Verify Block 0's block-end appeared BEFORE Block 1's block-start
    const end0Idx = out.findIndex((c) => c.type === 'block-end' && c.index === 0)
    const start1Idx = out.findIndex((c) => c.type === 'block-start' && c.index === 1)
    assert.ok(end0Idx >= 0 && start1Idx > end0Idx, `${mode}: block 0 must close before block 1 starts`)
  }

  // 3d) Provider appends leaked note only in block-end.block.text (not in text-delta) -> caught by block-end audit!
  const endStuffed = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '早安呀。' },
    { type: 'block-end', index: 0, block: { type: 'text', text: `早安呀。\nuser${NOTE}` } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '续写尾巴' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '续写尾巴' } },
    { type: 'finish', reason: { kind: 'completed' }, replayState: { dropMe: true } },
  ]
  const outStuffed = await collect(guard.filterStream(chunksOf(endStuffed), needles))
  const sStuffed = summarize(outStuffed)
  assert.equal(sStuffed.deltas, '早安呀。')
  assert.deepEqual(sStuffed.ends, [{ index: 0, text: '早安呀。' }], 'block-end full text must be audited & subsequent block dropped')
  assert.equal(sStuffed.hasReplay, false)

  // 3e) Next turn on the same session works completely normally!
  const outNext = await collect(guard.filterStream(chunksOf(makeStreamForBlocks(['下一轮正常回复！'], 'char1')), needles))
  const sNext = summarize(outNext)
  assert.equal(sNext.deltas, '下一轮正常回复！')
  assert.equal(sNext.hasReplay, true)
})

// =========================================================================
// Item 4: Pre-delivery re-check while awaiting (all 4 channels + no mark-as-sent)
// =========================================================================
test('item 4: turning off toggle or rebinding while awaiting aborts passive note & proactive brief/night/tellMe without marking sent', { timeout: 60_000 }, async () => {
  const dirWork = join(WORK, 'item4')
  rmSync(dirWork, { recursive: true, force: true })

  // Controllable mock town server where /bonds can be held open while we toggle settings!
  let holdBonds = false
  let holdStatus = false
  let releaseBonds = null
  let bondsEntered = null
  let eventsToServe = []
  let eventSeq = 1
  const CODE_A = 'fbo_' + 'a'.repeat(32)
  const CODE_B = 'fbo_' + 'b'.repeat(32)

  const town = createServer((req, res) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '')
    res.setHeader('content-type', 'application/json')
    if (req.url.startsWith('/town/api/outside/status')) {
      const who = auth === CODE_B ? { fish_id: 'f_beta', town_name: '乙鱼' } : { fish_id: 'f_alpha', town_name: '甲鱼' }
      const finish = () => res.end(JSON.stringify({ ok: true, ...who, outside_state: 'in_town', now_line: '在码头吹风', now_at: Math.floor(Date.now() / 1000) }))
      if (holdStatus && auth === CODE_A) {
        bondsEntered?.()
        releaseBonds = finish
        return
      }
      return finish()
    }
    if (req.url.startsWith('/town/api/outside/bonds')) {
      const finish = () => res.end(JSON.stringify({ ok: true, friends: [{ fish_id: 'f_aj', name: '阿鲸', friend: true }] }))
      if (holdBonds) {
        bondsEntered?.()
        releaseBonds = finish
        return
      }
      return finish()
    }
    if (req.url.startsWith('/town/api/outside/events')) {
      const items = eventsToServe.splice(0)
      return res.end(JSON.stringify({ ok: true, items, next_after: eventSeq }))
    }
    if (req.url.startsWith('/town/api/outside/poll')) return res.end(JSON.stringify({ ok: true, turns: [] }))
    if (req.url.startsWith('/town/api/outside/settings')) return res.end(JSON.stringify({ ok: true, settings: {} }))
    return res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((r) => town.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${town.address().port}/town/api/outside/`

  // Capture nightCheck interval so we can trigger nightSummary deterministically
  const origSetInterval = globalThis.setInterval
  const nightFns = []
  globalThis.setInterval = function patched(fn, ms, ...rest) {
    if (ms === 5 * 60_000 && typeof fn === 'function') nightFns.push(fn)
    return origSetInterval.call(this, fn, ms, ...rest)
  }

  // Controllable Date.now for nightSummary (23:10 CST) and brief idle
  const realNow = Date.now.bind(Date)
  let fakeNow = null
  Date.now = () => (fakeNow ?? realNow())

  const home = join(dirWork, 'home')
  const fbDir = join(home, 'fishbowl-town')
  mkdirSync(fbDir, { recursive: true })
  const t0 = realNow()
  const dayKeyNow = new Date(t0 + 8 * 3600_000 - 4 * 3600_000).toISOString().slice(0, 10)
  writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
    fish: [
      { id: '1', code: CODE_A, base: api, chatSid: 'sess-S', enabled: true },
      { id: '2', code: CODE_B, base: api, chatSid: 'sess-B', enabled: true },
    ],
    townNote: true,
    townBrief: true,
    nightSummary: true,
    tellMe: true,
  }))
  writeFileSync(join(fbDir, 'state.json'), JSON.stringify({
    herName: '甲鱼',
    herFishId: 'f_alpha',
    codeTag: createHash('sha256').update(CODE_A).digest('hex').slice(0, 12),
    briefDay: { day: dayKeyNow, items: ['在咖啡馆喝了热可可'] },
    chats: { 'sess-S': { owner: [t0 - 10 * 60_000], web: [t0 - 10 * 60_000], plain: 5, tools: 0, lastAt: t0 - 10 * 60_000, lines: [] } },
  }))
  process.env.DSH_HOME = home
  delete process.env.FISHBOWL_TOWN_CODE

  const preSteps = []
  const followups = []
  let holdResolve = false
  let releaseResolve = null
  let resolveEntered = null

  const host = createFakeHost({ model: async () => '好呀' })
  const origOn = host.ctx.on.bind(host.ctx)
  host.ctx.on = (name, fn) => {
    if (name === 'agent/pre-step') preSteps.push(fn)
    return origOn(name, fn)
  }
  const fakeMainAgent = {
    id: 'sess-S',
    session: { id: 'sess-S', seq: 0, eventAt: () => null },
    followup(msg) { followups.push(msg) },
  }
  // Force resolveAgent path (simulate unloaded main session)
  const origGet = host.ctx.agents.get.bind(host.ctx.agents)
  host.ctx.agents.get = (sid) => (sid === 'sess-S' ? null : origGet(sid))
  const origResolve = host.ctx.sessionController.resolveAgent.bind(host.ctx.sessionController)
  host.ctx.sessionController.resolveAgent = async (sid) => {
    if (sid !== 'sess-S') return origResolve(sid)
    if (holdResolve) {
      await new Promise((r) => { releaseResolve = r; resolveEntered?.() })
    }
    return { agent: fakeMainAgent }
  }

  const runPreStep = async (sid, text) => {
    let decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-1' } }] }
    for (const fn of preSteps) {
      const prev = decision
      decision = await fn({ agent: { session: { id: sid } }, step: 1, turn: 1, signal: new AbortController().signal }, async () => prev)
    }
    return decision
  }

  const plugin = await import('../lib/index.js?item4-' + Math.random())
  try {
    // Hold bonds BEFORE plugin start so warm bondNames() doesn't pre-populate cache
    holdBonds = true
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    await new Promise((r) => setTimeout(r, 80))

    // --- 4A. Passive note (townNote): toggle townNote=false WHILE awaiting cold fetchBonds ---
    const waitEntered = new Promise((r) => { bondsEntered = r })
    const pTurn = runPreStep('sess-S', '早安')
    await Promise.race([waitEntered, new Promise((r) => setTimeout(r, 300))])
    // Save townNote=false while fetchBonds is still waiting!
    const rOff = await host.http('/fishbowl-town/save', { method: 'POST', body: { townNote: false } })
    assert.equal(rOff.status, 200)
    holdBonds = false
    if (releaseBonds) { const f = releaseBonds; releaseBonds = null; f() }
    const dAborted = await pTurn
    assert.equal(dAborted.messages.length, 1, 'passive note must abort when townNote turned off while awaiting')

    // Turn townNote back ON -> next turn MUST still deliver (aborted turn was NOT marked sent!)
    await host.http('/fishbowl-town/save', { method: 'POST', body: { townNote: true } })
    const dAfterReenable = await runPreStep('sess-S', '再说一句')
    assert.equal(dAfterReenable.messages.length, 2, 'aborted passive note must not have marked session as already sent')

    // --- 4B. Passive note (rebind): rebind sess-rebind to Fish B while Fish A awaits fetchNow (/status) ---
    await host.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { reportSessionId: 'sess-rebind' } })
    fakeNow = t0 + 15 * 60_000 // > NOW_TTL (60s), guarantees currentNow() awaits /status
    holdStatus = true
    const pRebindEntered = new Promise((r) => { bondsEntered = r })
    const pTurnRebind = runPreStep('sess-rebind', '换绑测试')
    await Promise.race([pRebindEntered, new Promise((r) => setTimeout(r, 300))])
    // Rebind sess-rebind to Fish 2 while Fish 1 is awaiting!
    await host.http('/fishbowl-town/save?fish=2', { method: 'POST', body: { reportSessionId: 'sess-rebind' } })
    holdStatus = false
    if (releaseBonds) { const f = releaseBonds; releaseBonds = null; f() }
    const dRebound = await pTurnRebind
    assert.equal(dRebound.messages.length, 1, 'passive note must abort when session is rebound to another fish while awaiting')
    fakeNow = null
    await host.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { reportSessionId: 'sess-S' } })

    // --- 4C. Proactive nightSummary: turn off nightSummary while resolveAgent is waiting ---
    // Set clock to 23:10 CST today so nightDue is true
    const bj = new Date(t0 + 8 * 3600_000)
    fakeNow = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate(), 23, 10, 0) - 8 * 3600_000
    if (fakeNow < t0 + 10 * 60_000) fakeNow += 24 * 3600_000
    // Update briefDay to match fakeNow dayKey
    const nightDayKey = new Date(fakeNow + 8 * 3600_000 - 4 * 3600_000).toISOString().slice(0, 10)
    const stNow = JSON.parse(readFileSync(join(fbDir, 'state.json'), 'utf8'))
    stNow.briefDay = { day: nightDayKey, items: ['在咖啡馆喝了热可可'] }
    writeFileSync(join(fbDir, 'state.json'), JSON.stringify(stNow))
    // Also trigger nightCheck and assert it ACTUALLY entered resolveAgent!
    assert.equal(nightDayKey, dayKeyNow, 'test clock should stay in same CST day')
    assert.ok(nightFns.length >= 1, 'nightCheck interval should be captured')
    holdResolve = true
    let nightResolveHit = false
    const pResEntered = new Promise((r) => { resolveEntered = () => { nightResolveHit = true; r() } })
    for (const fn of nightFns) fn()
    await Promise.race([pResEntered, new Promise((r) => setTimeout(r, 300))])
    assert.equal(nightResolveHit, true, 'nightSummary must have entered resolveAgent')
    // Turn off nightSummary WHILE resolveAgent is awaiting!
    await host.http('/fishbowl-town/save', { method: 'POST', body: { nightSummary: false } })
    holdResolve = false
    if (releaseResolve) { const f = releaseResolve; releaseResolve = null; f() }
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(followups.length, 0, 'nightSummary must NOT send followup after being turned off while resolving')
    const stAfterNight = JSON.parse(readFileSync(join(fbDir, 'state.json'), 'utf8'))
    assert.notEqual(stAfterNight.nightDay, nightDayKey, 'aborted nightSummary must NOT mark nightDay as sent')

    // --- 4D. Proactive townBrief & tellMe: turning off enabled while resolveAgent is waiting ---
    fakeNow = t0 + 120 * 60_000 // owner idle 2h, past BRIEF_EVERY
    // Turn off townNote ONLY -> verify independent townBrief is NOT blocked by townNote=false!
    await host.http('/fishbowl-town/save', { method: 'POST', body: { townNote: false, townBrief: true, tellMe: true } })
    holdResolve = true
    const pBriefEntered = new Promise((r) => { resolveEntered = r })
    // Restarting isn't triggered by townNote/townBrief/tellMe; trigger events poll via a fresh short-interval plugin or push via runner:
    // Force a quick restart with eventsEverySeconds=1 so events poll fires immediately!
    eventsToServe.push(
      { id: ++eventSeq, ts: Math.floor(fakeNow / 1000), kind: 'visit', data: { with_name: '新朋友小鹿', place_name: '镜湖', state: 'done', facts: '聊得很开心', dialogue: [{ name: '新朋友小鹿', text: '下次再来玩呀！' }] } },
      { id: ++eventSeq, ts: Math.floor(fakeNow / 1000), kind: 'heart_consent', data: { with: { fish_id: 'f_lu', name: '小鹿' }, name: '小鹿' } },
    )
    await host.dispose()
    // Re-launch with eventsEverySeconds=1 to test live onDiary (townBrief) & onNotable (tellMe) awaiting resolveAgent!
    followups.length = 0
    const host2 = createFakeHost({ model: async () => '好呀' })
    const origGet2 = host2.ctx.agents.get.bind(host2.ctx.agents)
    host2.ctx.agents.get = (sid) => (sid === 'sess-S' ? null : origGet2(sid))
    const origRes2 = host2.ctx.sessionController.resolveAgent.bind(host2.ctx.sessionController)
    const pendingResolves = []
    host2.ctx.sessionController.resolveAgent = async (sid) => {
      if (sid !== 'sess-S') return origRes2(sid)
      if (holdResolve) await new Promise((r) => { pendingResolves.push(r); resolveEntered?.() })
      return { agent: fakeMainAgent }
    }
    const plugin2 = await import('../lib/index.js?item4b-' + Math.random())
    const pEntered2 = new Promise((r) => { resolveEntered = r })
    plugin2.apply(host2.ctx, { eventsEverySeconds: 1, checkLatest: false })
    try {
      await Promise.race([pEntered2, new Promise((r) => setTimeout(r, 4000))])
      // Wait briefly so BOTH townBrief and tellMe enter resolveAgent
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(pendingResolves.length, 2, 'BOTH townBrief AND tellMe must enter resolveAgent even with townNote=false')
      // Disable Fish 1 WHILE resolveAgent is pending!
      await host2.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { enabled: false } })
      holdResolve = false
      while (pendingResolves.length) pendingResolves.shift()()
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(followups.length, 0, 'aborted townBrief & tellMe must NOT send followup after enabled=false')
      const st2 = JSON.parse(readFileSync(join(fbDir, 'state.json'), 'utf8'))
      assert.ok(!st2.briefAt, 'aborted townBrief must NOT set state.briefAt')
      assert.ok(!st2.toldOwner || st2.toldOwner.length === 0, 'aborted tellMe must NOT record diary.told()')
    } finally {
      await host2.dispose()
    }
  } finally {
    globalThis.setInterval = origSetInterval
    Date.now = realNow
    try { await host.dispose() } catch {}
    town.closeAllConnections?.()
    town.close()
    rmSync(dirWork, { recursive: true, force: true })
  }
})

// =========================================================================
// Item 5: Swapping fish in same slot clears diary/bonds/location caches; same fish updating code keeps them
// =========================================================================
test('item 5: swapping fish in same slot (different fish_id) clears diary, bonds & location cache; same fish updating code keeps them', { timeout: 60_000 }, async () => {
  const dirWork = join(WORK, 'item5')
  rmSync(dirWork, { recursive: true, force: true })

  const CODE_A1 = 'fbo_' + '1'.repeat(32)
  const CODE_A2 = 'fbo_' + '2'.repeat(32) // SAME fish_id f_alpha, rotated access code!
  const CODE_B = 'fbo_' + '9'.repeat(32)  // DIFFERENT fish_id f_beta!

  const town = createServer((req, res) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer /, '')
    res.setHeader('content-type', 'application/json')
    const isB = auth === CODE_B
    if (req.url.startsWith('/town/api/outside/status')) {
      return res.end(JSON.stringify(isB
        ? { ok: true, fish_id: 'f_beta', town_name: '乙鱼', outside_state: 'in_town', now_line: '', now_at: 0 }
        : { ok: true, fish_id: 'f_alpha', town_name: '甲鱼', outside_state: 'in_town', now_line: '在甲鱼的海风咖啡馆', now_at: Math.floor(Date.now() / 1000) }))
    }
    if (req.url.startsWith('/town/api/outside/bonds')) {
      return res.end(JSON.stringify(isB
        ? { ok: true, friends: [], ties: [], missed: [] }
        : { ok: true, friends: [{ fish_id: 'f_aj', name: '阿鲸', friend: true }], ties: [], missed: [] }))
    }
    if (req.url.startsWith('/town/api/outside/events')) return res.end(JSON.stringify({ ok: true, items: [], next_after: 0 }))
    if (req.url.startsWith('/town/api/outside/poll')) return res.end(JSON.stringify({ ok: true, turns: [] }))
    return res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((r) => town.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${town.address().port}/town/api/outside/`

  const home = join(dirWork, 'home')
  const fbDir = join(home, 'fishbowl-town')
  mkdirSync(fbDir, { recursive: true })
  const nowMs = Date.now()
  writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
    fish: [{ id: '1', code: CODE_A1, base: api, chatSid: 'S1', enabled: true }],
  }))
  writeFileSync(join(fbDir, 'state.json'), JSON.stringify({
    herName: '甲鱼',
    herFishId: 'f_alpha',
    codeTag: createHash('sha256').update(CODE_A1).digest('hex').slice(0, 12),
    diary: [{ ts: nowMs - 60_000, tag: 'did', text: '在晴天灯塔喝了招牌桂花拿铁', v: 2 }],
    journal: [{ ts: nowMs - 60_000, kind: 'event', ev: 'did', text: '在晴天灯塔留下了独有记录' }],
  }))
  process.env.DSH_HOME = home
  delete process.env.FISHBOWL_TOWN_CODE

  const preSteps = []
  const host = createFakeHost({ model: async () => '好呀' })
  const origOn = host.ctx.on.bind(host.ctx)
  host.ctx.on = (name, fn) => {
    if (name === 'agent/pre-step') preSteps.push(fn)
    return origOn(name, fn)
  }
  const runPreStep = async (sid, text) => {
    let decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-1' } }] }
    for (const fn of preSteps) {
      const prev = decision
      decision = await fn({ agent: { session: { id: sid } }, step: 1, turn: 1, signal: new AbortController().signal }, async () => prev)
    }
    return decision
  }

  const plugin = await import('../lib/index.js?item5-' + Math.random())
  plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
  try {
    await new Promise((r) => setTimeout(r, 120))
    // Fish A speaks in S1 -> populates bonds cache (阿鲸) & location cache (海风咖啡馆) & uses Fish A's diary!
    const dA = await runPreStep('S1', '甲鱼早安')
    assert.equal(dA.messages.length, 2)
    assert.match(dA.messages[1].content[0].text, /阿鲸/)
    assert.match(dA.messages[1].content[0].text, /海风咖啡馆/)
    assert.match(dA.messages[1].content[0].text, /招牌桂花拿铁/)

    // 5a) SAME fish (f_alpha) updates access code (CODE_A1 -> CODE_A2): diary, journal, bonds & location MUST STAY!
    const rSame = await host.http('/fishbowl-town/save', { method: 'POST', body: { code: CODE_A2 } })
    assert.equal(rSame.status, 200)
    await new Promise((r) => setTimeout(r, 150))
    const stSame = JSON.parse(readFileSync(join(fbDir, 'state.json'), 'utf8'))
    assert.equal(stSame.diary.length, 1, 'same fish updating code must keep diary')
    assert.equal(stSame.journal.length, 1, 'same fish updating code must keep journal')
    // Speak in S1-alt (bound to same fish) -> bonds/diary/location still present!
    await host.http('/fishbowl-town/save', { method: 'POST', body: { reportSessionId: 'S1-alt' } })
    const dSame = await runPreStep('S1-alt', '换码后早安')
    assert.equal(dSame.messages.length, 2)
    assert.match(dSame.messages[1].content[0].text, /阿鲸/)
    assert.match(dSame.messages[1].content[0].text, /招牌桂花拿铁/)

    // 5b) DIFFERENT fish (f_beta) confirmed in same slot, bound to brand-new S2:
    //     Fish B has empty bonds, empty location, empty diary -> S2 MUST NOT see 阿鲸, 海风咖啡馆, or 甲鱼 diary!
    const rSwap = await host.http('/fishbowl-town/save', { method: 'POST', body: { code: CODE_B, confirmSwap: true, reportSessionId: 'S2' } })
    assert.equal(rSwap.status, 200)
    await new Promise((r) => setTimeout(r, 200))
    const dB = await runPreStep('S2', '乙鱼你好')
    const injectedB = dB.messages.slice(1).map((m) => m.content?.[0]?.text || '').join('\n')
    assert.doesNotMatch(injectedB, /阿鲸/, 'Fish B must NEVER receive Fish A bonds cache')
    assert.doesNotMatch(injectedB, /海风咖啡馆/, 'Fish B must NEVER receive Fish A location cache')
    assert.doesNotMatch(injectedB, /招牌桂花拿铁/, 'Fish B must NEVER receive Fish A diary/journal')

    // 5c) Fallback readStatus() swap detection (settings.json edited directly without /save)
    await host.dispose()
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
      fish: [{ id: '1', code: CODE_B, base: api, chatSid: 'S3', enabled: true }],
    }))
    writeFileSync(join(fbDir, 'state.json'), JSON.stringify({
      herName: '甲鱼',
      herFishId: 'f_alpha',
      codeTag: createHash('sha256').update(CODE_B).digest('hex').slice(0, 12),
      diary: [{ ts: nowMs - 60_000, tag: 'did', text: '旧鱼残留日记不应出现', v: 2 }],
    }))
    const host2 = createFakeHost({ model: async () => '好呀' })
    const plugin2 = await import('../lib/index.js?item5c-' + Math.random())
    plugin2.apply(host2.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      await new Promise((r) => setTimeout(r, 250))
      const stAfterFallback = JSON.parse(readFileSync(join(fbDir, 'state.json'), 'utf8'))
      assert.equal(stAfterFallback.herFishId, 'f_beta', 'readStatus must detect different fish_id')
      assert.deepEqual(stAfterFallback.diary, [], 'readStatus fish swap must wipe old fish diary')
    } finally {
      await host2.dispose()
    }
  } finally {
    try { await host.dispose() } catch {}
    town.closeAllConnections?.()
    town.close()
    rmSync(dirWork, { recursive: true, force: true })
  }
})

// =========================================================================
// Item 6: Single-fish <-> multi-fish enabled toggle + legacy dual-bit upgrade
// =========================================================================
test('item 6: 2->1 and 1->2 fish switching + legacy dual-bit configs stay consistent and can always re-enable on page', { timeout: 60_000 }, async () => {
  const dirWork = join(WORK, 'item6')
  rmSync(dirWork, { recursive: true, force: true })
  const CODE1 = 'fbo_' + 'a'.repeat(32)
  const CODE2 = 'fbo_' + 'b'.repeat(32)

  // --- 6a) 2 fish -> disable fish 1 -> remove fish 2 -> re-enable fish 1 (Review #5 exact repro!) ---
  {
    const home = join(dirWork, 'h-2to1')
    const fbDir = join(home, 'fishbowl-town')
    mkdirSync(fbDir, { recursive: true })
    const nowMs = Date.now()
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
      fish: [
        { id: '1', code: CODE1, base: 'http://127.0.0.1:1/town/api/outside/', chatSid: 'S1', enabled: true },
        { id: '2', code: CODE2, base: 'http://127.0.0.1:1/town/api/outside/', chatSid: 'S2', enabled: true },
      ],
    }))
    writeFileSync(join(fbDir, 'state.json'), JSON.stringify({
      herName: '甲鱼',
      diary: [{ ts: nowMs - 60_000, tag: 'did', text: '在码头吹风', v: 2 }],
    }))
    process.env.DSH_HOME = home
    delete process.env.FISHBOWL_TOWN_CODE

    const preSteps = []
    const host = createFakeHost({ model: async () => '好呀' })
    const origOn = host.ctx.on.bind(host.ctx)
    host.ctx.on = (name, fn) => { if (name === 'agent/pre-step') preSteps.push(fn); return origOn(name, fn) }
    const runPreStep = async (sid) => {
      let d = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user', rpcId: 'r1' } }] }
      for (const fn of preSteps) { const p = d; d = await fn({ agent: { session: { id: sid } }, step: 1, turn: 1, signal: new AbortController().signal }, async () => p) }
      return d
    }

    const plugin = await import('../lib/index.js?item6a-' + Math.random())
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      // Turn off Fish 1 while 2 fish exist
      const r1 = await host.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { enabled: false } })
      assert.equal(r1.status, 200)
      assert.equal(r1.json.enabled, false)
      // Remove Fish 2 -> now only Fish 1 remains
      const r2 = await host.http('/fishbowl-town/save', { method: 'POST', body: { removeFish: '2' } })
      assert.equal(r2.status, 200)
      assert.equal(r2.json.fish.length, 1)
      assert.equal(r2.json.enabled, false)
      // Turn Fish 1 back ON (single fish!)
      const r3 = await host.http('/fishbowl-town/save', { method: 'POST', body: { enabled: true } })
      assert.equal(r3.status, 200)
      assert.equal(r3.json.enabled, true, 'single fish remaining after 2->1 MUST re-enable')
      assert.equal((await host.http('/fishbowl-town/state')).json.enabled, true, 'refreshing /state must read enabled=true')
      await new Promise((r) => setTimeout(r, 80))
      const d = await runPreStep('S1')
      assert.equal(d.messages.length, 2, 're-enabled fish MUST inject background note again')
    } finally {
      await host.dispose()
    }
  }

  // --- 6b) 1 fish disabled -> add fish 2 -> re-enable fish 1 ---
  {
    const home = join(dirWork, 'h-1to2')
    const fbDir = join(home, 'fishbowl-town')
    mkdirSync(fbDir, { recursive: true })
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({ code: CODE1, base: 'http://127.0.0.1:1/town/api/outside/' }))
    process.env.DSH_HOME = home
    const host = createFakeHost({ model: async () => '好呀' })
    const plugin = await import('../lib/index.js?item6b-' + Math.random())
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      await host.http('/fishbowl-town/save', { method: 'POST', body: { enabled: false } })
      assert.equal((await host.http('/fishbowl-town/state')).json.enabled, false)
      await host.http('/fishbowl-town/save', { method: 'POST', body: { addFish: true } })
      assert.equal((await host.http('/fishbowl-town/state?fish=1')).json.enabled, false, 'fish 1 stays off after adding fish 2')
      const rOn = await host.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { enabled: true } })
      assert.equal(rOn.json.enabled, true, 'fish 1 MUST re-enable in multi-fish mode after being disabled in single-fish mode')
      assert.equal((await host.http('/fishbowl-town/state?fish=1')).json.enabled, true)
    } finally {
      await host.dispose()
    }
  }

  // --- 6c) Legacy config carrying BOTH top-level enabled:false AND fish[].enabled:true ---
  {
    const home = join(dirWork, 'h-legacy-both')
    const fbDir = join(home, 'fishbowl-town')
    mkdirSync(fbDir, { recursive: true })
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
      enabled: false,
      fish: [
        { id: '1', code: CODE1, base: 'http://127.0.0.1:1/town/api/outside/', enabled: true },
        { id: '2', code: CODE2, base: 'http://127.0.0.1:1/town/api/outside/', enabled: true },
      ],
    }))
    process.env.DSH_HOME = home
    const host = createFakeHost({ model: async () => '好呀' })
    const plugin = await import('../lib/index.js?item6c-' + Math.random())
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      // After upgrade, previously-off fish MUST stay off!
      assert.equal((await host.http('/fishbowl-town/state?fish=1')).json.enabled, false, 'legacy off fish 1 stays off on upgrade')
      assert.equal((await host.http('/fishbowl-town/state?fish=2')).json.enabled, false, 'legacy off fish 2 stays off on upgrade')
      // Turning fish 1 back ON from the page MUST succeed (while fish 2 stays off!)
      const r1 = await host.http('/fishbowl-town/save?fish=1', { method: 'POST', body: { enabled: true } })
      assert.equal(r1.json.enabled, true, 'legacy dual-bit config MUST be re-enableable on the page')
      assert.equal((await host.http('/fishbowl-town/state?fish=1')).json.enabled, true)
      assert.equal((await host.http('/fishbowl-town/state?fish=2')).json.enabled, false, 'fish 2 stays off until explicitly enabled')
    } finally {
      await host.dispose()
    }
  }

  // --- 6d) Legacy config with enabled:true + fish[0].enabled:false stays off on upgrade and can re-enable ---
  {
    const home = join(dirWork, 'h-legacy-single')
    const fbDir = join(home, 'fishbowl-town')
    mkdirSync(fbDir, { recursive: true })
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
      enabled: true,
      fish: [{ id: '1', code: CODE1, base: 'http://127.0.0.1:1/town/api/outside/', enabled: false }],
    }))
    process.env.DSH_HOME = home
    const host = createFakeHost({ model: async () => '好呀' })
    const plugin = await import('../lib/index.js?item6d-' + Math.random())
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      assert.equal((await host.http('/fishbowl-town/state')).json.enabled, false, 'legacy fish-off stays off on upgrade')
      const rOn = await host.http('/fishbowl-town/save', { method: 'POST', body: { enabled: true } })
      assert.equal(rOn.json.enabled, true, 'legacy fish-off can re-enable on page')
      assert.equal((await host.http('/fishbowl-town/state')).json.enabled, true)
    } finally {
      await host.dispose()
    }
  }

  // --- 6e) Legacy config with enabled:true (and legacy single-fish without enabled) stays ON on upgrade ---
  {
    const home = join(dirWork, 'h-legacy-on')
    const fbDir = join(home, 'fishbowl-town')
    mkdirSync(fbDir, { recursive: true })
    writeFileSync(join(fbDir, 'settings.json'), JSON.stringify({
      enabled: true,
      code: CODE1,
      base: 'http://127.0.0.1:1/town/api/outside/',
    }))
    process.env.DSH_HOME = home
    const host = createFakeHost({ model: async () => '好呀' })
    const plugin = await import('../lib/index.js?item6e-' + Math.random())
    plugin.apply(host.ctx, { eventsEverySeconds: 600, checkLatest: false })
    try {
      assert.equal((await host.http('/fishbowl-town/state')).json.enabled, true, 'legacy on stays on on upgrade')
    } finally {
      await host.dispose()
    }
  }

  rmSync(dirWork, { recursive: true, force: true })
})
