// 0.9.29（反馈 12-08 00:4x）：fishbowl_town_go 同时填了 plan 和 wish，plan 整个丢了——
// 真数据：plan「去鲸喜游戏城（s_443222a6）玩，先打气球，再玩一局赛车」+ wish「嗯~你喜欢玩什么就玩什么 你开心最重要」，
// 小镇只看到 wish，把她带去了窗边海味铺。现在 plan 一律留着当她自己的打算，主人的话另记一格。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groundAnswer } from '../lib/ground.js'
import { createJournal } from '../lib/journal.js'
import { createChatTools } from '../lib/chat-tools.js'
import { createChatDecide } from '../lib/chat-decide.js'
import { buildTurnPrompt } from '../lib/prompt.js'
import { TownError } from '../lib/town-client.js'

const log = { info() {}, warn() {}, debug() {}, error() {} }
const PLAN = '去鲸喜游戏城（s_443222a6）玩，先打气球，再玩一局赛车'
const OWNER = '嗯~你喜欢玩什么就玩什么 你开心最重要'

function goTool() {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = { status: async () => ({ outside_state: 'in_town', now_line: '在家' }), agency: async () => { throw new TownError('TOWN_RATE_LIMITED', 429, '', 30) } }
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱' }).find((t) => t.name === 'fishbowl_town_go')
  return { go, journal, state }
}

const agencyTurn = (id, reasons = ['idle']) => ({ turn_id: id, kind: 'agency', deadline: Date.now() / 1000 + 120,
  packet: { purpose: 'agency', reasons, as: '小爱', actions: ['none'],
    messages: [{ role: 'system', content: '【叫醒你的事】' }, { role: 'user', content: '【情况】\n{"附近的地方":["s_9a1b2c3d「窗边海味铺」20 米","s_443222a6「鲸喜游戏城」300 米"]}' }],
    reply: { format: 'json', max_chars: 1600, hint: '{"wake":{"choice":"keep"}}' },
    isle: { version: 'v1', within_s: 120, ask: { type: 'wake', events: [] } } } })

test('plan only: her own plan, no owner words', async () => {
  const { go, journal } = goTool()
  const out = await go.execute({ plan: '去镜湖边走走' }, {})
  const w = journal.wishState()
  assert.equal(w.text, '去镜湖边走走')
  assert.equal(w.own, true)
  assert.equal(w.owner, undefined)
  assert.match(out, /你自己的打算（「去镜湖边走走」）/)
})

test('wish only: the owner\'s words, not her plan (unchanged)', async () => {
  const { go, journal } = goTool()
  const out = await go.execute({ wish: '去镜湖边走走吧' }, {})
  const w = journal.wishState()
  assert.equal(w.text, '去镜湖边走走吧')
  assert.equal(w.own, false)
  assert.equal(journal.wishOwner(), '')
  assert.match(out, /主人的话（「去镜湖边走走吧」）/)
})

test('both: plan kept as her own plan, the owner\'s words in their own slot (not glued into the plan)', async () => {
  const { go, journal } = goTool()
  const out = await go.execute({ plan: PLAN, wish: OWNER }, {})
  const w = journal.wishState()
  assert.equal(w.text, PLAN, 'the plan with the shop number reaches the town turn')
  assert.equal(w.own, true)
  assert.equal(w.owner, OWNER)
  assert.equal(journal.wishOwner(), OWNER)
  assert.match(out, /你自己的打算（主人的话也一起带上了）/)
  assert.match(out, /s_443222a6/)
  const rep = journal.report({})
  assert.match(rep, /照着去：「去鲸喜游戏城（s_443222a6）/)
  assert.match(rep, /主人那时也说了：「嗯~你喜欢玩什么/)
  assert.match(journal.history().join('\n'), /跟主人说想：「去鲸喜游戏城.*（主人说：「嗯~/)
})

test('both identical: just her plan, no duplicate owner line', async () => {
  const { go, journal } = goTool()
  await go.execute({ plan: '去镜湖', wish: '去镜湖' }, {})
  const w = journal.wishState()
  assert.equal(w.text, '去镜湖')
  assert.equal(w.own, true)
  assert.equal(w.owner, undefined)
})

test('agency prompt: her plan block first, then the owner\'s words under their own label (never 「主人刚才在聊天里跟你说」 for the plan)', () => {
  const p = buildTurnPrompt(agencyTurn('a'), { role: 'execute', wish: PLAN, wishOwn: true, wishOwner: OWNER })
  const i = p.indexOf('【你自己定的打算】')
  const j = p.indexOf('【主人也在聊天里跟你说】')
  assert.ok(i >= 0 && j > i, 'own plan first, owner after')
  assert.ok(p.includes(`「${PLAN}」`))
  assert.ok(p.includes(`「${OWNER}」——是主人的提议`))
  assert.ok(!p.includes('【主人刚才在聊天里跟你说】'))
  assert.ok(!/她|他想/.test(p.slice(j, j + 80)))
  const plain = buildTurnPrompt(agencyTurn('b'), { role: 'execute', wish: PLAN, wishOwn: true })
  assert.ok(!plain.includes('【主人也在聊天里跟你说】'))
})

test('real case: both filled → the 「照着办」 route runs and the first stop goes to s_443222a6, not 窗边海味铺', async () => {
  const { go, journal, state } = goTool()
  await go.execute({ plan: PLAN, wish: OWNER }, {})
  const chatLink = { mainChat: () => ({ sid: 'main-1', how: 'bound' }), ownerIdleMs: () => 10 * 60_000, ownerLife: () => [] }
  const d = createChatDecide({ brain: { async ask() { return '' } }, chatLink, journal, log, config: {}, state })
  assert.deepEqual(d.route(agencyTurn('a1', ['wake'])), { role: 'execute' })
  const a = { action: 'none', wake: { choice: 'plan', plan: { doing: '随便逛逛', stops: [{ go: 's_9a1b2c3d', do: 'look', stay: 15 }] } }, note: '主人说我开心就好' }
  const g = groundAnswer(a, { wish: journal.wishState().text, turn: agencyTurn('a1', ['wake']), ask: 'wake' })
  assert.equal(g.changed, true)
  assert.equal(g.dest, 's_443222a6')
  assert.equal(g.answer.wake.plan.stops[0].go, 's_443222a6')
})
