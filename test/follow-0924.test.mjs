// 0.9.24（反馈 #99，12-01 13:36–13:57 一条 DSH 鱼连叫四轮「去 B-0348 门口等」都没走过去）：
// 真数据——岛上的号被隐私过滤换成「（一串数字）」、模型猜成她自己的楼、回执写「什么都不做」「成了」、限流说「大约 1 分钟」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scrubText, scrubLife, echoIndex, textHits, ISLE_REF } from '../lib/bridge.js'
import { actsOn, destsOf, groundAnswer, missedDest } from '../lib/ground.js'
import { createJournal, describeDecision, wishReceipt } from '../lib/journal.js'
import { createMindLog, receiptText } from '../lib/mind-log.js'
import { createRunner } from '../lib/runner.js'
import { createChatTools } from '../lib/chat-tools.js'
import { wishPullDue } from '../lib/chat-decide.js'
import { TownError } from '../lib/town-client.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = { info() {}, warn() {}, debug() {}, error() {} }
const WISH = '走回 B-0348 门口等，不回家不出镇'

const wakeTurn = (id, extra = '') => ({ turn_id: id, kind: 'agency', deadline: Date.now() / 1000 + 120,
  packet: { purpose: 'agency', reasons: ['pulled', 'wake'], as: '小爱', actions: ['none'],
    messages: [{ role: 'system', content: '【叫醒你的事】' }, { role: 'user', content: `【情况】\n{"我的":["B-0176「商铺街的独栋」承包"],"附近的地方":["s_f83fff30「灿灿大饭店」15 米"]}${extra}` }],
    reply: { format: 'json', max_chars: 1600, hint: '{"wake":{"choice":"keep"}}（这一回合要的："wake"）' },
    isle: { version: 'v1', within_s: 120, ask: { type: 'wake', events: [] } } } })

test('privacy filter keeps island numbers (B-0348, L-1146, s_f83fff30) and still hides phone / QQ / mail', () => {
  assert.equal(scrubText('走回 B-0348 门口等'), '走回 B-0348 门口等')
  assert.equal(scrubText('去 L-1146 和 s_f83fff30，A-0007 也行'), '去 L-1146 和 s_f83fff30，A-0007 也行')
  assert.equal(scrubText('我的 QQ 是 12345678，B-0348 门口见'), '我的 QQ 是 （一串数字），B-0348 门口见')
  assert.match(scrubText('手机 138 0013 8000 别告诉别人，去 B-0348'), /（一串数字）.*B-0348/)
  assert.equal(scrubText('B-0348 的 abc@example.com'), 'B-0348 的 （邮箱）')
  assert.deepEqual(scrubLife(['主人（1 分钟前）：去 B-0348 找夜夜，我的号 12345678']), ['主人（1 分钟前）：去 B-0348 找夜夜，我的号 （一串数字）'])
  // a number glued to letters other than an island prefix is still a number
  assert.equal(scrubText('编号 X-123456'), '编号 X-（一串数字）')
  assert.ok(!ISLE_REF.test('12345678'))
})

test('echo check: the digits of an island number in her owner\'s chat are not a leak when she says the number in a stop', () => {
  const idx = echoIndex(['主人（2 分钟前）：去 B-0348 门口等夜夜', '主人（1 分钟前）：我手机 13800138000'])
  assert.deepEqual(textHits('B-0348', idx), [], 'B-0348 is a place, not a secret')
  assert.deepEqual(textHits('13800138000', idx), ['13800138000'], 'the phone number still is')
})

test('destsOf: island numbers first (B / L / A, shop id), in order; field numbers are not places to walk to', () => {
  assert.deepEqual(destsOf('走回 B-0348 门口等'), ['B-0348'])
  assert.deepEqual(destsOf('先去 L-1146 再去 B-0348，别忘了 b-0348'), ['L-1146', 'B-0348'])
  assert.deepEqual(destsOf('去 s_f83fff30 吃饭'), ['s_f83fff30'])
  assert.deepEqual(destsOf('去 P-13 那块田'), [])
  assert.deepEqual(destsOf('去夜夜家门口敲门'), [])
  // 4-digit canonical form
  assert.deepEqual(destsOf('去 B-348'), ['B-0348'], 'the town reads B-348 as B-0348, so does the plugin')
  assert.deepEqual(destsOf('去 B-0348-2F'), ['B-0348-2F'])
})

test('destsOf: no number — the shop name she wrote, found in the town\'s own list for this turn', () => {
  const turn = wakeTurn('t')
  assert.deepEqual(destsOf('去灿灿大饭店吃点东西', turn), ['s_f83fff30'])
  assert.deepEqual(destsOf('去小店吃点东西', turn), [])
})

test('groundAnswer (real 13:42:45): she wrote 「回 B-0348」, the model wrote 「家」 → the first stop is B-0348, waiting there is rest, not none', () => {
  const a = { action: 'none', wake: { choice: 'plan', plan: { doing: '主人喊我回去', stops: [{ go: '家', do: 'rest', stay: 20 }], then: 'again' }, say: '我这就回来啦' }, note: '主人喊我回去，我这就回家。' }
  const g = groundAnswer(a, { wish: WISH, turn: wakeTurn('t'), ask: 'wake' })
  assert.equal(g.changed, true)
  assert.equal(g.dest, 'B-0348')
  assert.equal(g.was, '家')
  assert.deepEqual(g.answer.wake.plan.stops, [{ go: 'B-0348', do: 'rest', stay: 20 }])
  assert.equal(g.answer.wake.choice, 'plan')
  assert.equal(g.answer.wake.say, '我这就回来啦', 'her words are untouched')
  assert.equal(a.wake.plan.stops[0].go, '家', 'the original object is not changed')
})

test('groundAnswer (real 13:43:46): her own building B-0176 instead of B-0348 → B-0348; the stop after it (B-0176 rest) is dropped', () => {
  const a = { action: 'none', wake: { choice: 'plan', plan: { doing: '去那栋 B 开头的楼', stops: [{ go: 'B-0176', do: 'look', stay: 10 }, { go: 'B-0176', do: 'rest', stay: 20 }] } } }
  const g = groundAnswer(a, { wish: WISH, turn: wakeTurn('t'), ask: 'wake' })
  assert.equal(g.changed, true)
  assert.deepEqual(g.answer.wake.plan.stops, [{ go: 'B-0348', do: 'look', stay: 10 }], 'her own do (look) is kept, only the place is hers to the wish')
  assert.equal(g.was, 'B-0176')
})

test('groundAnswer (real 13:47:02): 「keep」 while the old plan walks somewhere else → a plan to B-0348 (wait there)', () => {
  const g = groundAnswer({ action: 'none', wake: { choice: 'keep', say: '我在门口等着你' } }, { wish: WISH, turn: wakeTurn('t'), ask: 'wake' })
  assert.equal(g.changed, true)
  assert.equal(g.answer.wake.choice, 'plan')
  assert.deepEqual(g.answer.wake.plan.stops, [{ go: 'B-0348', do: 'rest', stay: 20 }])
  assert.equal(g.answer.wake.say, '我在门口等着你')
})

test('groundAnswer (real 13:36:32): 「knock 夜夜家」 with the number in the wish → go B-0348, still a knock on 夜夜', () => {
  const a = { action: 'none', wake: { choice: 'plan', plan: { doing: '去敲门', stops: [{ go: '夜夜家', do: 'knock', stay: 20 }] } } }
  const g = groundAnswer(a, { wish: '去夜夜的小窝 B-0348 门口敲门', turn: wakeTurn('t'), ask: 'wake' })
  assert.equal(g.changed, true)
  assert.equal(g.answer.wake.plan.stops[0].go, 'B-0348')
  assert.equal(g.answer.wake.plan.stops[0].do, 'knock')
})

test('groundAnswer: a plan turn (ask=plan) puts the stops under plan; a stop already going there, a refusal, an answer, no number, other turns: not touched', () => {
  const p = groundAnswer({ action: 'none', plan: { doing: '歇着', stops: [{ go: '家', do: 'rest' }] } }, { wish: WISH, turn: wakeTurn('t'), ask: 'plan' })
  assert.equal(p.changed, true)
  assert.equal(p.answer.plan.stops[0].go, 'B-0348')
  assert.ok(p.answer.plan.doing, 'her own doing stays')
  const ok = { action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'b-348', do: 'look' }, { go: 'B-0348', do: 'rest' }] } } }
  assert.equal(groundAnswer(ok, { wish: WISH, ask: 'wake' }).changed, false, 'one stop already goes to B-0348 (any spelling of the number counts)')
  assert.equal(groundAnswer({ action: 'none', note: '办不了：楼关着', wake: { choice: 'keep' } }, { wish: WISH, ask: 'wake' }).changed, false, 'her own refusal stays hers')
  assert.equal(groundAnswer({ action: 'none', wake: { choice: 'answer', answer: { ref: 'r1', yes: true } } }, { wish: WISH, ask: 'wake' }).changed, false, 'answering someone is not turned into a walk')
  assert.equal(groundAnswer({ action: 'none', wake: { choice: 'keep' } }, { wish: '去夜夜家门口敲门', ask: 'wake' }).changed, false, 'no number, no shop: the model decides')
  assert.equal(groundAnswer({ action: 'none' }, { wish: WISH, ask: '' }).changed, false, 'not a plan / wake turn')
  assert.equal(groundAnswer({ action: 'none' }, { wish: '', ask: 'wake' }).changed, false)
})

test('groundAnswer: stops after the first stay only when her wish mentions them (no 「回家」 she did not ask for)', () => {
  const a = { action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0176', do: 'look' }, { go: '家', do: 'sleep' }] } } }
  assert.deepEqual(groundAnswer(a, { wish: WISH, ask: 'wake' }).answer.wake.plan.stops.map((s) => s.go), ['B-0348'])
  assert.deepEqual(groundAnswer(a, { wish: '去 B-0348 等，晚上回家睡觉', ask: 'wake' }).answer.wake.plan.stops.map((s) => s.go), ['B-0348', '家'])
})

test('actsOn / missedDest', () => {
  assert.equal(actsOn({ action: 'none' }), false)
  assert.equal(actsOn({ action: 'none', note: '先歇着' }), false)
  assert.equal(actsOn({ action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0348', do: 'rest' }] } } }), true)
  assert.equal(actsOn({ action: 'none', wake: { choice: 'keep' } }), true)
  assert.equal(actsOn({ action: 'signup', game: 'ddz' }), true)
  assert.equal(actsOn({ action: 'none', world: { do: 'walk', to: '镜湖' } }), true)
  assert.equal(actsOn({ action: 'none', world: { do: 'look', topic: '地' } }), false)
  assert.equal(missedDest({ wake: { plan: { stops: [{ go: '家' }] } } }, WISH), 'B-0348')
  assert.equal(missedDest({ wake: { plan: { stops: [{ go: 'B-0348' }] } } }, WISH), '')
})

// ---- the receipt she tells her owner from ----
test('receipts: 「什么都不做，歇着」 is never said of a plan that walks; the destination and the town\'s refusal are in it', () => {
  const state = {}
  const j = createJournal({ state, saveState: () => {} })
  j.wish(WISH)
  assert.match(state.ownerWish.text, /B-0348/, 'the number survives into her wish')
  j.decision({ action: 'none', note: '主人喊回去，我往那栋楼去。', wake: { choice: 'plan', plan: { doing: 'x', stops: [{ go: 'B-0348', do: 'rest' }] } } },
    { turnId: 't1', wish: { ts: state.ownerWish.ts, verdict: 'done' }, grounded: { changed: true, dest: 'B-0348', was: '家' } })
  const e = j.decisionsSince(0)[0]
  const line = wishReceipt(e)
  assert.doesNotMatch(line, /什么都不做/)
  assert.match(line, /往B-0348去/)
  assert.match(line, /岛上 1 站/)
  assert.match(line, /打算里写的是B-0348，你写的是「家」，插件已经按B-0348交给小镇了/)
  assert.match(describeDecision({ action: 'none', note: '往那儿去', route: 'B-0348歇着', dest: 'B-0348', stopsN: 1 }, '小镇那边替你定了'), /^小镇那边替你定了：往B-0348去（岛上 1 站：B-0348歇着）/)
  assert.match(describeDecision({ action: 'none', kept: true }, '小镇那边替你定了'), /接着走原来的路线/)
  assert.match(describeDecision({ action: 'none' }, '你决定'), /什么都不做，歇着/, 'a real nothing is still nothing')
})

test('receipts: the town\'s refusal is said with its reason; its old 「什么也没做」 line is not repeated for a plan that walks', () => {
  const state = {}
  const j = createJournal({ state, saveState: () => {} })
  j.wish('去 B-0348', { own: true })
  j.decision({ action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0348', do: 'look' }] } } }, { wish: { ts: state.ownerWish.ts, verdict: 'done' }, receipt: { ok: true, reason: '计划一站也没收下：B-0348 去不了' } })
  assert.match(describeDecision(j.decisionsSince(0)[0]), /小镇回：计划一站也没收下：B-0348 去不了/)
  j.wish('去 B-0348', { own: true })
  j.decision({ action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0348', do: 'look' }] } } }, { wish: { ts: state.ownerWish.ts, verdict: 'done' }, receipt: { ok: true, reason: '她这次什么也没做（none）。' } })
  assert.doesNotMatch(describeDecision(j.decisionsSince(0)[0]), /小镇回/)
})

test('mind log: 「成了」 only when the town really said so; a round that did nothing for a wish is 「没办」', () => {
  const walk = { action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0348', do: 'rest' }] } } }
  assert.equal(receiptText({ ok: true, reason: '她这次什么也没做（none）。' }, { a: walk }), '岛上 1 站交上去了，人到没到看「你现在」')
  assert.equal(receiptText({ ok: true, reason: '她这次什么也没做（none）。' }, { a: { action: 'none' } }), '没办：这一回合什么也没做')
  assert.equal(receiptText({ ok: true, reason: '计划一站也没收下：楼号不对' }, { a: walk }), '没办：计划一站也没收下：楼号不对')
  assert.equal(receiptText({ ok: true, reason: '新计划交给岛上了，从现在开始：等夜夜。' }, { a: walk }), '成了：新计划交给岛上了，从现在开始：等夜夜。')
  assert.equal(receiptText({ ok: false, reason: '门关着' }), '没成：门关着')
  assert.equal(receiptText({ ok: true }), '')
  assert.equal(receiptText(null), '')
  assert.equal(receiptText({ ok: true, reason: 'x' }, { verdict: 'blocked', why: '这一回合没写要去哪' }), '没办：这一回合没写要去哪')
  const m = createMindLog({})
  m.decided(wakeTurn('t'), walk, { role: 'pull', receipt: { ok: true, reason: '她这次什么也没做（none）。' }, grounded: { changed: true, dest: 'B-0348', was: '家' } })
  assert.match(m.list()[0].rc, /交上去了.*打算里的B-0348她没写进去，插件替她填上了/)
})

// ---- the whole turn, through the runner ----
function runOnce(turn, reply, { wish, role = 'pull', own = false } = {}) {
  const posted = []
  let polled = 0
  const client = {
    async turns(_wait, signal) { polled++; if (polled === 1) return { turns: [turn] }; await sleep(100); if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' }); return { turns: [] } },
    async answer(id, body) { posted.push([id, JSON.parse(body)]); return { ok: true, receipt: { ok: true, reason: '她这次什么也没做（none）。' } } },
    async events() { return { next: 1, items: [] } },
    async isleStatic() { return { version: 'v1', blocks: {} } },
  }
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  if (wish) journal.wish(wish, { own })
  const prompts = []
  const brain = { async ask(_s, p) { prompts.push(p); return reply } }
  const mind = createMindLog({})
  const chatDecide = { route: () => ({ role }), after() {}, take: () => null }
  const runner = createRunner({ client, brain, log, state, journal, mindLog: mind, chatDecide, config: { eventsEveryMs: 60_000 } })
  return { runner, posted, journal, mind, prompts, state }
}

test('runner (real 13:43:46): the model answers B-0176, the town gets B-0348; her receipt says so', { timeout: 20_000 }, async () => {
  const reply = JSON.stringify({ action: 'none', note: '主人喊回去，我往那栋楼去。', wake: { choice: 'plan', plan: { doing: '去那栋 B 开头的楼', stops: [{ go: 'B-0176', do: 'look', stay: 10 }, { go: 'B-0176', do: 'rest', stay: 20 }] }, say: '我来啦' } })
  const w = runOnce(wakeTurn('ot_1'), reply, { wish: WISH })
  assert.match(w.prompts.length ? '' : '', /^$/)
  w.runner.start()
  try { for (let i = 0; i < 80 && !w.posted.length; i++) await sleep(25); await sleep(50) } finally { await w.runner.stop() }
  assert.equal(w.posted.length, 1)
  assert.deepEqual(w.posted[0][1].wake.plan.stops, [{ go: 'B-0348', do: 'look', stay: 10 }])
  assert.equal(w.posted[0][1].wake.say, '我来啦')
  assert.match(w.prompts[0], /走回 B-0348 门口等/, 'the model is told the real number')
  const e = w.journal.decisionsSince(0)[0]
  assert.equal(e.grounded, 'B-0348')
  assert.equal(e.groundedWas, 'B-0176')
  assert.match(w.mind.list()[0].rc, /交上去了/)
  assert.doesNotMatch(w.mind.list()[0].rc, /成了/)
})

test('runner: a wish and a round with no stop at all (just none) is 「没办」, the wish stays for the next try; a refusal she wrote stays her refusal', { timeout: 20_000 }, async () => {
  const w = runOnce(wakeTurn('ot_2'), JSON.stringify({ action: 'none', note: '先歇着', wake: { choice: 'say', say: '嗯' } }), { wish: '去逛逛', own: true, role: 'execute' })
  w.runner.start()
  try { for (let i = 0; i < 80 && !w.posted.length; i++) await sleep(25); await sleep(50) } finally { await w.runner.stop() }
  const e = w.journal.decisionsSince(0)[0]
  assert.equal(e.wishBlocked, true)
  assert.match(wishReceipt(e), /没办成：这一回合她没写要去哪（先歇着）/)
  assert.equal(w.journal.wishState().st, 'blocked', 'her plan is kept, not dropped')
  assert.match(w.mind.list()[0].rc, /^没办：/)
  const r = runOnce(wakeTurn('ot_3'), JSON.stringify({ action: 'none', note: '办不了：楼关着', wish: 'blocked' }), { wish: WISH })
  r.runner.start()
  try { for (let i = 0; i < 80 && !r.posted.length; i++) await sleep(25); await sleep(50) } finally { await r.runner.stop() }
  assert.equal(r.posted[0][1].wake, undefined, 'a refusal the model wrote is posted as she wrote it')
  assert.match(wishReceipt(r.journal.decisionsSince(0)[0]), /没办成：楼关着/)
})

test('runner: rules turns (a guest, an invitation) are answered as she wrote them; the wish is not turned into a walk', { timeout: 20_000 }, async () => {
  const reply = JSON.stringify({ action: 'none', wake: { choice: 'keep' } })
  const w = runOnce(wakeTurn('ot_4'), reply, { wish: WISH, role: 'rules' })
  w.runner.start()
  try { for (let i = 0; i < 80 && !w.posted.length; i++) await sleep(25); await sleep(50) } finally { await w.runner.stop() }
  assert.deepEqual(w.posted[0][1], { action: 'none', wake: { choice: 'keep' } })
})

// ---- the wait ----
function goTool(error) {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = { status: async () => ({ outside_state: 'in_town', now_line: '在北环路边上，往 B-0348 走' }), agency: async () => { throw error } }
  const tools = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱' })
  return { go: tools.find((t) => t.name === 'fishbowl_town_go'), journal, state, client }
}

test('go: the town says 49 s — she is told 49 seconds (not "about a minute"), and the plugin asks again by itself at that moment', async () => {
  const { go, journal } = goTool(new TownError('TOWN_RATE_LIMITED', 429, '', 49))
  const out = await go.execute({ wish: WISH }, {})
  assert.match(out, /还要等 49 秒/)
  assert.doesNotMatch(out, /大约 1 分钟/)
  assert.match(out, /到点插件会自己再请小镇叫你一次/)
  assert.match(out, /走回 B-0348 门口等/, 'the wish she is told it kept still has the number')
  const w = journal.wishState()
  assert.equal(w.urgent, true)
  assert.ok(w.pullAfter > Date.now() + 40_000 && w.pullAfter < Date.now() + 60_000, 'now + 49 s + 2 s')
  assert.equal(wishPullDue(w, { now: w.pullAfter - 1, due: Date.now() + 3600_000, mayPull: false }), false)
  assert.equal(wishPullDue(w, { now: w.pullAfter, due: Date.now() + 3600_000, mayPull: false }), true, 'not held back by her own next wake time, resting or quiet hours')
})

test('go: longer waits are minutes; a wish nobody was limited on has no urgent retry', async () => {
  const a = goTool(new TownError('TOWN_RATE_LIMITED', 429, '', 150))
  assert.match(await a.go.execute({ plan: '去镜湖' }, {}), /还要等 3 分钟/)
  const s = {}
  const j = createJournal({ state: s, saveState: () => {} })
  j.wish('去镜湖')
  assert.equal(j.wishState().urgent, undefined)
  assert.equal(wishPullDue(j.wishState(), { now: Date.now() + 30_000, due: 0, mayPull: true }), false, 'the old 60-second guard still holds without a limit')
})

test('go: after the town session answers, the tool result says where she is now (a finished round is not "arrived")', async () => {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = { status: async () => ({ outside_state: 'in_town', now_line: '在北环路边上，往 B-0348 走' }), agency: async () => { journal.decision({ action: 'none', wake: { choice: 'plan', plan: { stops: [{ go: 'B-0348', do: 'rest' }] } } }, { wish: { ts: state.ownerWish.ts, verdict: 'done' } }) } }
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱' }).find((t) => t.name === 'fishbowl_town_go')
  const out = await go.execute({ wish: WISH }, {})
  assert.match(out, /往B-0348去/)
  assert.match(out, /你现在：在北环路边上，往 B-0348 走。/)
  assert.match(out, /回合办完不等于人已经到了/)
  assert.doesNotMatch(out, /什么都不做/)
})
