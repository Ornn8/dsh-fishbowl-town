// 0.8.0「在聊天里拿主意」（主人 11-16：「插件里会话都不是她……是不是可以直接接到她主会话」→「可以」「默认开」）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildAsk, createChatDecide, planOf, PLAN_MARK, NOTE_ASKING, NOTE_WAITING } from '../lib/chat-decide.js'
import { createJournal } from '../lib/journal.js'
import { createRunner } from '../lib/runner.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = { info() {}, warn() {}, debug() {}, error() {} }
const agencyTurn = (id, reasons = ['idle']) => ({ turn_id: id, kind: 'agency', deadline: Date.now() / 1000 + 25,
  packet: { purpose: 'agency', reasons, messages: [{ role: 'system', content: '拿主意的规则' }, { role: 'user', content: '码头上有人在泡水；麦香面包房在烤面包。' }],
    reply: { format: 'json', hint: '{"action":"none"}', max_chars: 400 } } })

function world({ idleMs = 10 * 60_000, reply = `好呀，我想去码头泡一会儿，晒晒太阳。\n${PLAN_MARK}去码头泡一会儿` } = {}) {
  const state = {}
  const journal = createJournal({ state })
  const asked = []
  const brain = { async ask(slot, text) { asked.push(text); brain.slots.push(slot); return reply }, slots: [] }
  const chatLink = { mainChat: () => ({ sid: 'main-1', how: 'bound' }), ownerIdleMs: () => idleMs, ownerLife: () => ['主人（5 分钟前）：今天好累，想吃面'] }
  const config = {}
  const decide = createChatDecide({ brain, chatLink, journal, log, config, state })
  return { state, journal, asked, brain, chatLink, config, decide }
}

test('her plan line is read from her reply; the ask says it is the plugin and shows the town', () => {
  assert.equal(planOf(`嗯嗯\n${PLAN_MARK}报名打一局斗地主。`), '报名打一局斗地主')
  assert.equal(planOf(`${PLAN_MARK}：歇着`), '歇着')
  assert.equal(planOf('今天不想动'), null)
  const ask = buildAsk(agencyTurn('x'))
  assert.match(ask, /插件发的，不是主人说的话/)
  assert.match(ask, /码头上有人在泡水/)
  assert.match(ask, /最后单独一行写「【小镇打算】你要做的事」/)
  assert.match(ask, /不发给他，也不会出现在你们的聊天里/)
  const askWithLife = buildAsk(agencyTurn('y'), ['主人（1 分钟前）：想吃面'])
  assert.match(askWithLife, /你主人刚才跟你聊过。/)
  assert.doesNotMatch(askWithLife, /想吃面|你和主人最近的事/)
})

test('0.9.2 a decision turn is her own quiet think (never his chat), with their recent chat; her plan becomes her own wish; the next turn is the town session following it', async () => {
  const w = world()
  const first = w.decide.take(agencyTurn('a1'))
  assert.deepEqual(JSON.parse(first), { action: 'none', next_wake: 8, note: '在聊天里想想接下来去哪', deferred: true })
  for (let i = 0; i < 20 && w.decide.busy; i++) await sleep(5)
  assert.equal(w.asked.length, 1)
  assert.deepEqual(w.brain.slots, ['agency'])
  assert.match(w.asked[0], /你主人刚才跟你聊过。/)
  assert.doesNotMatch(w.asked[0], /今天好累|想吃面/)
  assert.equal(w.journal.pendingWish(), '去码头泡一会儿')
  assert.equal(w.journal.wishIsOwn(), true)
  assert.match(w.journal.report(), /你定了小镇的打算：「去码头泡一会儿」/)
  // the next decision turn: her plan is waiting -> the town session carries it out
  assert.equal(w.decide.take(agencyTurn('a2')), null)
  assert.deepEqual(w.decide.route(agencyTurn('a3')), { role: 'execute' })
})

// 0.9.0「主聊天拿主意」（主人 11-18「太割裂了」→「新的作为首选」）
test('0.9.0 routes: her plan -> execute; urgent -> rules by her rules; no chat / switch off -> the town session as before', async () => {
  const w = world()
  w.journal.wish('去码头泡一会儿', { own: true })
  assert.deepEqual(w.decide.route(agencyTurn('c1')), { role: 'execute' })
  const must = world()
  assert.deepEqual(must.decide.route(agencyTurn('c2', ['invited'])), { role: 'rules' })
  assert.deepEqual(must.decide.route(agencyTurn('c3', ['meet_ask', 'table'])), { role: 'rules' })
  const pulled = world()
  const r = pulled.decide.route(agencyTurn('c4', ['pulled', 'table']))
  assert.ok(r.answer, 'the plugin\'s own start pull is no longer handed to the town session')
  const off = world()
  off.config.decideInChat = false
  assert.equal(off.decide.route(agencyTurn('c5')), null)
  const none = world()
  none.chatLink.mainChat = () => null
  assert.equal(none.decide.route(agencyTurn('c6')), null)
})

test('0.9.0 he is away: ask once, then wait decideEveryMinutes without calling the town session; no plan line twice -> fallback once', async () => {
  let t = 1_800_000_000_000
  const state = {}
  const journal = createJournal({ state, now: () => t })
  const asked = []
  let reply = '嗯'
  const brain = { async ask(_slot, text) { asked.push(text); return reply } }
  const chatLink = { mainChat: () => ({ sid: 'main-1' }), ownerIdleMs: () => 10 * 60_000 }
  const notes = []
  const diary = { note: (text, tag) => notes.push([tag, text]) }
  const config = {}
  const d = createChatDecide({ brain, chatLink, journal, diary, log, config, state, now: () => t })
  const a1 = JSON.parse(d.route(agencyTurn('d1')).answer)
  assert.deepEqual(a1, { action: 'none', next_wake: 8, note: NOTE_ASKING, deferred: true })
  for (let i = 0; i < 20 && d.busy; i++) await sleep(5)
  assert.equal(state.decideMiss, 1)
  t += 30 * 60_000
  const wait = JSON.parse(d.route(agencyTurn('d2')).answer)
  assert.equal(wait.note, NOTE_WAITING)
  assert.equal(wait.next_wake, 90, 'waits until 120 minutes after the last ask')
  assert.equal(asked.length, 1)
  t += 91 * 60_000
  d.route(agencyTurn('d3'))
  for (let i = 0; i < 20 && d.busy; i++) await sleep(5)
  assert.equal(asked.length, 2)
  assert.equal(state.decideMiss, 2)
  assert.deepEqual(d.route(agencyTurn('d4')), { role: 'fallback' })
  assert.equal(state.decideMiss, 0)
  d.after('fallback', { action: 'pier', note: '想去晒太阳' })
  assert.equal(notes[0][0], 'did')
  assert.match(notes[0][1], /前两次没顾上细想，这次你在岛上先定了：去码头（想去晒太阳）/)
  d.after('rules', { action: 'visit' })
  assert.match(notes[1][1], /按自己定的规矩先答了：去找朋友串门/)
  config.decideEveryMinutes = 30
  t += 31 * 60_000
  reply = `好\n${PLAN_MARK}先去码头，晚上八点报名斗地主`
  d.route(agencyTurn('d5'))
  for (let i = 0; i < 20 && d.busy; i++) await sleep(5)
  assert.equal(journal.pendingWish(), '先去码头，晚上八点报名斗地主')
  assert.deepEqual(d.route(agencyTurn('d6')), { role: 'execute' })
})

test('0.9.2 he is talking: nothing rides on his words (owner 11-19 「逐条报影响用户体验」); she still thinks quietly at the interval', async () => {
  let t = 1_800_000_000_000
  const state = {}
  const journal = createJournal({ state, now: () => t })
  const asked = []
  const brain = {
    async ask(_slot, text) { asked.push(text); return `嗯
${PLAN_MARK}去找阿鲸串门` },
    async askOwnerChat() { throw new Error('never in his chat') },
    watchReply() { throw new Error('never watches his chat') },
  }
  const chatLink = { mainChat: () => ({ sid: 'main-1' }), ownerIdleMs: () => 30_000 }
  const d = createChatDecide({ brain, chatLink, journal, log, config: {}, state, now: () => t })
  const a = JSON.parse(d.route(agencyTurn('e1')).answer)
  assert.equal(a.note, NOTE_ASKING)
  assert.equal(d.pendingNote('main-1'), '')
  d.noteSent('main-1')
  for (let i = 0; i < 20 && d.busy; i++) await sleep(5)
  assert.equal(asked.length, 1)
  assert.equal(journal.pendingWish(), '去找阿鲸串门')
  journal.decision({ action: 'visit' })
  t += 10 * 60_000
  assert.equal(JSON.parse(d.route(agencyTurn('e3')).answer).note, NOTE_WAITING)
  assert.equal(asked.length, 1)
})

test('0.9.0 town-context: the waiting ask is appended to his note and marked sent', async () => {
  const { createTownContext } = await import('../lib/town-context.js')
  let pending = '【小镇在等你定】测试'
  const sent = []
  const tc = createTownContext({ fetchBonds: async () => ({ ok: true }), isOwnerChat: () => true, now: () => 1_800_000_000_000, extras: () => ({}),
    decide: { pendingNote: () => pending, noteSent: (sid) => { sent.push(sid); pending = '' } } })
  const out = await tc.forTurn('s1')
  assert.match(out, /【小镇在等你定】测试/)
  assert.match(out, /^【鱼缸小镇插件 · 背景备注】/)
  assert.deepEqual(sent, ['s1'])
})

test('0.9.0 prompts: execute keeps to her plan; rules answers only the urgent thing', async () => {
  const { buildTurnPrompt } = await import('../lib/prompt.js')
  const ex = buildTurnPrompt(agencyTurn('p1'), { wish: '先去码头，晚上八点报名斗地主', wishOwn: true, role: 'execute' })
  assert.match(ex, /照你定的去做/)
  assert.match(ex, /不要换成别的事/)
  assert.match(ex, /办不了：原因/)
  const ru = buildTurnPrompt(agencyTurn('p2', ['invited']), { role: 'rules', rules: { text: '朋友约我都去' } })
  assert.match(ru, /有件事要马上回/)
  assert.match(ru, /只答眼前这件事/)
  assert.match(ru, /朋友约我都去/)
  const plain = buildTurnPrompt(agencyTurn('p3'), {})
  assert.match(plain, /该你自己拿主意了/)
  assert.doesNotMatch(plain, /照你在聊天里定的/)
})

test('the runner answers the town at once with a short wait and never calls the town session for that turn', { timeout: 20_000 }, async () => {
  const w = world()
  let polled = 0
  const posted = []
  const client = {
    async turns(_wait, signal) {
      polled++
      if (polled === 1) return { turns: [agencyTurn('ot_1')] }
      await sleep(200); if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
      return { turns: [] }
    },
    async answer(id, body) { posted.push([id, body]); return { ok: true } },
    async events() { return { next: 1, items: [] } },
  }
  const calls = []
  const brain = { async ask(slot, text) { calls.push([slot, text]); return `好呀
${PLAN_MARK}去码头泡一会儿` } }
  const decide = createChatDecide({ brain, chatLink: w.chatLink, journal: w.journal, log, config: {}, state: w.state })
  const runner = createRunner({ client, brain, log, journal: w.journal, chatDecide: decide, config: { eventsEveryMs: 60_000 } })
  runner.start()
  try {
    for (let i = 0; i < 50 && !posted.length; i++) await sleep(50)
    assert.equal(posted.length, 1)
    assert.deepEqual(JSON.parse(posted[0][1]), { action: 'none', next_wake: 8, note: '在聊天里想想接下来去哪', deferred: true })
    for (let i = 0; i < 20 && decide.busy; i++) await sleep(10)
    assert.equal(calls.length, 1, 'only her quiet think; the turn itself was answered at once')
    assert.match(calls[0][1], /不发给他/)
    assert.equal(w.journal.pendingWish(), '去码头泡一会儿')
  } finally {
    await runner.stop()
  }
})

test('0.9.0 runner: with her plan waiting the town session gets the execute prompt and the answer is marked as hers', { timeout: 20_000 }, async () => {
  const w = world()
  w.journal.wish('去码头泡一会儿', { own: true })
  let polled = 0
  const posted = []
  const prompts = []
  const client = {
    async turns(_wait, signal) {
      polled++
      if (polled === 1) return { turns: [agencyTurn('ot_9')] }
      await sleep(200); if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
      return { turns: [] }
    },
    async answer(id, body) { posted.push([id, body]); return { ok: true } },
    async events() { return { next: 1, items: [] } },
  }
  const brain = { async ask(_slot, prompt) { prompts.push(prompt); return '{"action":"pier","note":"晒太阳","plan":{"hours":1,"doing":"码头泡着"}}' } }
  const decide = createChatDecide({ brain, chatLink: w.chatLink, journal: w.journal, log, config: {}, state: w.state })
  const runner = createRunner({ client, brain, log, journal: w.journal, chatDecide: decide, config: { eventsEveryMs: 60_000 } })
  runner.start()
  try {
    for (let i = 0; i < 50 && !posted.length; i++) await sleep(50)
    assert.equal(posted.length, 1)
    assert.match(prompts[0], /照你定的去做/)
    const a = JSON.parse(posted[0][1])
    assert.equal(a.action, 'pier')
    assert.equal(a.note, '照你在聊天里定的：晒太阳')
    assert.equal(w.journal.pendingWish(), '', 'her plan is used up by this decision')
  } finally {
    await runner.stop()
  }
})

test('0.9.0 brain.watchReply: her reply of the turn running in his chat comes back when the turn ends', { timeout: 20_000 }, async () => {
  const { mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { createFakeHost } = await import('./fake-dsh-host.mjs')
  const { createDshBrain } = await import('../lib/dsh-brain.js')
  const stateDir = join(tmpdir(), 'fbt-watch-' + Math.random().toString(16).slice(2, 10), 'fishbowl-town')
  mkdirSync(stateDir, { recursive: true })
  const host = createFakeHost({ model: async () => `好呀～\n${PLAN_MARK}去码头泡一会儿`, latencyMs: 5 })
  const brain = createDshBrain({ ctx: host.ctx, config: { preset: 'fishbowl-town', fastMode: true }, log, stateDir, state: {}, saveState: () => {} })
  host.ctx.on('session/event', (session, event) => brain.onSessionEvent(session, event))
  const chat = await host.ownerChat('和小圆子聊天')
  const said = chat.say('今天好累')
  const reply = await brain.watchReply(chat.sid, { timeoutMs: 5000 })
  await said
  assert.equal(planOf(reply), '去码头泡一会儿')
  const { rmSync } = await import('node:fs')
  rmSync(join(stateDir, '..'), { recursive: true, force: true })
})

test('0.9.3 visit target: a real id or her name, never the placeholder (11-19 小馋鱼 「目标不对」)', async () => {
  const { buildTurnPrompt } = await import('../lib/prompt.js')
  const turn = agencyTurn('v1')
  turn.packet.actions = ['none', 'visit'] // 0.9.17：小镇没列动作就只有 none；这条测的是小镇列了 visit 时
  for (const role of ['execute', undefined]) {
    const text = buildTurnPrompt(turn, { wish: '去找鱼圆串门', wishOwn: true, role })
    assert.doesNotMatch(text, /"target": "fish_id"/)
    assert.match(text, /名单里没有的鱼，直接写鱼的名字/)
  }
})

// 0.9.8：小镇到了她自己定的时间来叫她（reasons 里有 'wake'）：一定是她的模型来定，插件不再自己回「过一会儿再叫我」
test("0.9.8 'wake': inside decideEveryMinutes the town session decides now (role wake); outside it she thinks first as before; her plan / urgent still win", async () => {
  let t = 1_800_000_000_000
  const state = {}
  const journal = createJournal({ state, now: () => t })
  const asked = []
  const brain = { async ask(_slot, text) { asked.push(text); return `嗯\n${PLAN_MARK}去镜湖边走走` } }
  const chatLink = { mainChat: () => ({ sid: 'main-1' }), ownerIdleMs: () => 10 * 60_000 }
  const notes = []
  const diary = { note: (text, tag) => notes.push([tag, text]) }
  const d = createChatDecide({ brain, chatLink, journal, diary, log, config: {}, state, now: () => t })
  assert.equal(JSON.parse(d.route(agencyTurn('w1', ['wake'])).answer).note, NOTE_ASKING, 'long enough since the last think: she thinks first, as before')
  for (let i = 0; i < 20 && d.busy; i++) await sleep(5)
  assert.equal(asked.length, 1)
  assert.deepEqual(d.route(agencyTurn('w2', ['wake'])), { role: 'execute' }, 'her plan waiting -> carried out')
  journal.decision({ action: 'none', plan: { hours: 1, doing: '在镜湖边走走' } })
  t += 60 * 60_000
  assert.equal(JSON.parse(d.route(agencyTurn('w3', ['idle'])).answer).note, NOTE_WAITING, 'a town look of its own still waits for the interval')
  assert.deepEqual(d.route(agencyTurn('w4', ['wake'])), { role: 'wake' }, 'her own time inside the interval: decided now, by her model')
  assert.deepEqual(d.route(agencyTurn('w5', ['wake', 'idle'])), { role: 'wake' })
  assert.deepEqual(d.route(agencyTurn('w6', ['wake', 'invited'])), { role: 'rules' })
  assert.equal(asked.length, 1, 'no extra think inside the interval')
  d.after('wake', { action: 'visit', target: '阿鲸', place: '面包房' })
  assert.deepEqual(notes.at(-1), ['did', '你自己定的时间到了，你在岛上照打算定了：去面包房找阿鲸串门'])
  const { buildTurnPrompt } = await import('../lib/prompt.js')
  const p = buildTurnPrompt(agencyTurn('w7', ['wake']), { role: 'wake' })
  assert.match(p, /该你自己拿主意了 · 你自己定的时间到了/)
  assert.match(p, /你上次自己定的再拿主意的时间/)
})

test("0.9.9 'pulled' after 「去小镇」 (her words kept): the town session decides now (role pull), never 「等聊天里的鱼定」; the plugin's start pull still waits", async () => {
  const start = world()
  assert.ok(start.decide.route(agencyTurn('p0', ['pulled', 'table'])).answer, 'start pull, nothing kept: as before')
  const w = world()
  w.journal.wish('主人想让你去小镇玩', { own: false })
  assert.deepEqual(w.decide.route(agencyTurn('p1', ['pulled', 'table'])), { role: 'pull' })
  assert.deepEqual(w.decide.route(agencyTurn('p2', ['pulled', 'invited'])), { role: 'rules' }, 'urgent still first')
  const own = world()
  own.journal.wish('去镜湖边走走', { own: true })
  assert.deepEqual(own.decide.route(agencyTurn('p3', ['pulled'])), { role: 'execute' }, 'her own plan: carried out')
  assert.equal(w.asked.length, 0, 'no extra think in the plugin session')
  const notes = []
  const d = createChatDecide({ brain: w.brain, chatLink: w.chatLink, journal: w.journal, diary: { note: (text, tag) => notes.push([tag, text]) }, log, config: {}, state: w.state })
  d.after('pull', { action: 'visit', target: '阿鲸', place: '面包房' })
  assert.deepEqual(notes.at(-1), ['did', '你刚才说要去小镇，你在岛上照意思定了：去面包房找阿鲸串门'])
  const { buildTurnPrompt } = await import('../lib/prompt.js')
  const p = buildTurnPrompt(agencyTurn('p4', ['pulled']), { role: 'pull', wish: '主人想让你去小镇玩', wishOwn: false })
  assert.match(p, /该你自己拿主意了 · 你刚说要去/)
  assert.match(p, /主人想让你去小镇玩/)
})

test("0.9.8 runner: a 'wake' turn inside the interval goes to her model (never skipped as idle, never answered by the plugin)", { timeout: 20_000 }, async () => {
  const { createSchedule } = await import('../lib/schedule.js')
  const w = world()
  w.state.chatDecideAt = Date.now() - 10 * 60_000 // she thought 10 minutes ago
  const schedule = createSchedule({ state: w.state, getConfig: () => ({}) })
  schedule.settle({ action: 'none', next_wake: 30 })
  w.state.wake.at = Date.now() + 5 * 60_000 // the plugin's clock says five more minutes: the town's own time still counts
  let polled = 0
  const posted = []
  const prompts = []
  const client = {
    async turns(_wait, signal) {
      polled++
      if (polled === 1) return { turns: [agencyTurn('ot_w', ['wake'])] }
      await sleep(200); if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
      return { turns: [] }
    },
    async answer(id, body) { posted.push([id, body]); return { ok: true } },
    async events() { return { next: 1, items: [] } },
  }
  const brain = { async ask(_slot, prompt) { prompts.push(prompt); return '{"action":"none","note":"去镜湖边坐坐","plan":{"hours":2,"doing":"镜湖边坐坐"}}' } }
  const decide = createChatDecide({ brain, chatLink: w.chatLink, journal: w.journal, log, config: {}, state: w.state })
  const runner = createRunner({ client, brain, log, journal: w.journal, schedule, chatDecide: decide, config: { eventsEveryMs: 60_000 } })
  runner.start()
  try {
    for (let i = 0; i < 50 && !posted.length; i++) await sleep(50)
    assert.equal(posted.length, 1)
    assert.equal(prompts.length, 1, 'her model answered this turn')
    assert.match(prompts[0], /你自己定的时间到了/)
    const a = JSON.parse(posted[0][1])
    assert.equal(a.note, '去镜湖边坐坐')
    assert.equal(a.next_wake, 120, 'her own next time goes back to the town')
    assert.ok(!runner.stats.skipped && !runner.stats.chatDecide)
  } finally {
    await runner.stop()
  }
})

// 0.9.18（11-25 核实）：「主聊天拿主意」那一问以前带的是主人没过滤的原话，也不看「说漏 3 次就停用」
test('0.9.18 the decide ask carries the scrubbed life (same as the town turns); off -> none; her plan is stored scrubbed', async () => {
  const raw = ['主人（5 分钟前）：我手机 138 0013 8000，邮箱 abc@example.com，明天去火车站']
  const mk = ({ ownerLife, reply = `好\n${PLAN_MARK}去火车站接 13800138000 的朋友` } = {}) => {
    const state = {}
    const journal = createJournal({ state })
    const asked = []
    const brain = { async ask(slot, text) { asked.push(text); return reply } }
    const chatLink = { mainChat: () => ({ sid: 'main-1', how: 'bound' }), ownerIdleMs: () => 10 * 60_000, ownerLife: () => raw }
    const decide = createChatDecide({ brain, chatLink, journal, log, config: {}, state, ownerLife })
    return { journal, asked, decide }
  }
  // 0.9.30：后台规划也不带主人私聊原话与事实，仅在有近期聊天时附不含原话的状态
  const a = mk()
  a.decide.take(agencyTurn('p1'))
  for (let i = 0; i < 20 && a.decide.busy; i++) await sleep(5)
  assert.equal(a.asked.length, 1)
  assert.match(a.asked[0], /你主人刚才跟你聊过。/)
  assert.doesNotMatch(a.asked[0], /138|8000|abc@example\.com|明天去火车站|你和主人最近的事/)
  assert.equal(a.journal.pendingWish(), '去火车站接 （一串数字） 的朋友')
  // injected (index.js: echoOff -> []): the ask has no owner status at all
  const b = mk({ ownerLife: () => [] })
  b.decide.take(agencyTurn('p2'))
  for (let i = 0; i < 20 && b.decide.busy; i++) await sleep(5)
  assert.equal(b.asked.length, 1)
  assert.doesNotMatch(b.asked[0], /你主人刚才跟你聊过|你和主人最近的事|火车站/)
  // injected lines still emit only non-verbatim status, never raw text
  const c = mk({ ownerLife: () => ['主人（1 分钟前）：想吃面'] })
  c.decide.take(agencyTurn('p3'))
  for (let i = 0; i < 20 && c.decide.busy; i++) await sleep(5)
  assert.match(c.asked[0], /你主人刚才跟你聊过。/)
  assert.doesNotMatch(c.asked[0], /想吃面|火车站/)
})

test('0.9.18 a wish from the main-chat tool is stored scrubbed too', () => {
  const state = {}
  const journal = createJournal({ state })
  journal.wish('去 https://x.cn/a 那家店，找 @小王 要 6222 0000 1111 的卡', { own: true })
  assert.equal(journal.pendingWish(), '去 （链接） 那家店，找 （某人） 要 （一串数字） 的卡')
  journal.wish('https://x.cn/a')
  assert.equal(journal.pendingWish(), '（链接）')
})
