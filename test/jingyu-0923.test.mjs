// 0.9.23 鲸遇（主人 11-30 凌晨）：
//  - 新的回合种类 jingyu：长轮询报 jingyu；不走作息闸和「聊天里拿主意」；回答里的 phone 不拿掉；jy 最多 3 件；
//  - 「在主聊天的上下文里问她，但这一来一回不发到聊天里」：分叉主聊天、在副本里问、答完归档副本；做不到落到插件自己的小会话；
//  - 「一天刷几次鲸遇」默认 10、下限 1、不设上限；报给小镇；
//  - 守则 hold / 回声检查在鲸遇回合里照样管；「小手机」字样改「鲸遇」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost } from './fake-dsh-host.mjs'
import { createDshBrain, FORK_MAX } from '../lib/dsh-brain.js'
import { createRunner } from '../lib/runner.js'
import { createJournal } from '../lib/journal.js'
import { createMindLog, whyText } from '../lib/mind-log.js'
import { TURN_KINDS, createTownClient, jingyuN, kindsFor } from '../lib/town-client.js'
import { JINGYU_PER_DAY_DEFAULT, JY_INTRO, JY_KEEP, buildJingyuPrompt, createJingyuAsk, holdJingyu, isJingyu, jingyuWithinMs, perDayNotice, perDayOf, readJingyu, summaryLine, whereOf } from '../lib/jingyu.js'
import { createChatTools, CHAT_TOOL_NAMES } from '../lib/chat-tools.js'
import { createSocialServe, createSocialTools } from '../lib/social-tools.js'
import { renderPhone } from '../lib/extras.js'
import { createSchedule } from '../lib/schedule.js'
import { createChatLink } from '../lib/chat-link.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'jingyu-0923')
const quiet = { info() {}, warn() {}, debug() {}, error() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const turn = (id = 'jy_1', extra = {}) => ({ turn_id: id, kind: 'jingyu', deadline: Date.now() / 1000 + 120,
  packet: { ref: 'jy:1', game: 'jingyu', purpose: 'jingyu', as: '小雫', isle: { within_s: 120 },
    messages: [{ role: 'system', content: '鲸遇说明：like / say / hi / no / post / avatar，一次最多 3 件' },
      { role: 'user', content: JSON.stringify({ 消息: [{ from: { fish_id: 'f_whale', 名字: '阿鲸' }, text: '晚上来码头吗' }], 动态: [{ post: 'm123', 名字: '小栗', text: '今天的栗子热饭铺' }] }) }],
    reply: { format: 'json', hint: '{"jy":[…],"phone":[…]}', max_chars: 600 }, ...extra } })

// ---------- 一天刷几次 ----------
test('一天刷几次鲸遇：默认 10，下限 1，不设上限，0 和负数按 1 并提示', () => {
  assert.equal(JINGYU_PER_DAY_DEFAULT, 10)
  assert.deepEqual(perDayOf(undefined), { n: 10, adjusted: false, from: null })
  assert.deepEqual(perDayOf(''), { n: 10, adjusted: false, from: null })
  assert.deepEqual(perDayOf('abc'), { n: 10, adjusted: false, from: null })
  assert.equal(perDayOf(10).n, 10)
  assert.equal(perDayOf('3').n, 3)
  assert.equal(perDayOf(1).adjusted, false)
  assert.deepEqual(perDayOf(0), { n: 1, adjusted: true, from: 0 })
  assert.deepEqual(perDayOf(-5), { n: 1, adjusted: true, from: -5 })
  assert.equal(perDayOf(0.4).n, 1)
  assert.equal(perDayOf(2.6).n, 3)
  assert.equal(perDayOf(500).n, 500, '没有上限')
  assert.equal(perDayOf(100000).n, 100000, '没有上限')
  assert.match(perDayNotice(0), /最少是 1，你填的是 0，已经按 1 算/)
})

test('鲸遇在哪里问她：只认 own，别的都是默认 chat', () => {
  assert.equal(whereOf(undefined), 'chat')
  assert.equal(whereOf('chat'), 'chat')
  assert.equal(whereOf('own'), 'own')
  assert.equal(whereOf('xx'), 'chat')
})

// ---------- 回合种类 ----------
test('长轮询报 jingyu；回合种类和时限', () => {
  assert.equal(TURN_KINDS, 'activity,build,jingyu')
  assert.equal(isJingyu(turn()), true)
  assert.equal(isJingyu({ kind: 'activity' }), false)
  assert.equal(jingyuWithinMs(turn()), 120_000)
  assert.equal(jingyuWithinMs(turn('x', { isle: undefined })), 120_000, '小镇没写时限：120 秒')
  assert.equal(jingyuWithinMs(turn('x', { isle: undefined, within_s: 90 })), 90_000)
  assert.equal(jingyuWithinMs({ kind: 'agency', packet: {} }), 0)
})

test('town client：jingyu 读、jingyuDo 写；取活时 kinds 里写 jingyu:N（主人定的一天几次）', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, text: async () => '{"ok":true}', headers: { get: () => null } } }
  const c = createTownClient({ base: 'https://town.test/town/api/outside/', code: 'fbo_x', fetchImpl })
  await c.jingyu('feed')
  await c.jingyuDo({ jy: [{ do: 'like', post: 'm1' }], ref: 'p1' })
  await c.turns(1)
  assert.match(calls[0].url, /\/jingyu\?section=feed$/)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[1].method, 'POST')
  assert.deepEqual(calls[1].body, { jy: [{ do: 'like', post: 'm1' }], ref: 'p1' })
  assert.match(calls[2].url, /kinds=activity%2Cbuild%2Cjingyu%3A10/, '默认 10')
  let n = 250
  const c2 = createTownClient({ base: 'https://town.test/town/api/outside/', code: 'fbo_x', fetchImpl, jingyuPerDay: () => n })
  await c2.turns(1)
  n = 0
  await c2.turns(1)
  n = 'abc'
  await c2.turns(1)
  assert.deepEqual(calls.slice(3).map((x) => decodeURIComponent(new URL(x.url).searchParams.get('kinds'))), ['activity,build,jingyu:250', 'activity,build,jingyu:1', 'activity,build,jingyu:10'], '主人改了下一次取活就生效；0 当 1；读不出当 10；不设上限')
})

test('jingyuN / kindsFor：默认 10、下限 1、不设上限', () => {
  assert.equal(jingyuN(undefined), 10)
  assert.equal(jingyuN(''), 10)
  assert.equal(jingyuN('x'), 10)
  assert.equal(jingyuN(0), 1)
  assert.equal(jingyuN(-4), 1)
  assert.equal(jingyuN(2.6), 3)
  assert.equal(jingyuN(100000), 100000)
  assert.equal(kindsFor(7), 'activity,build,jingyu:7')
})

// ---------- 提示词和答案 ----------
test('提示词：副本里带说明和「别提主人」，不带最近的事；自己的会话里带最近的事', () => {
  const chat = buildJingyuPrompt(turn(), { secondsLeft: 100, where: 'chat', life: ['主人（刚刚）：我今天在医院'], rules: { text: '少说两句', hold: [] } })
  assert.match(chat, /^【鱼缸小镇 · 刷鲸遇】你在小镇叫「小雫」 · 100 秒内回答/)
  assert.ok(chat.includes(JY_INTRO))
  assert.ok(chat.includes(JY_KEEP))
  assert.match(chat, /不会出现在你们的聊天里，只交给小镇/)
  assert.doesNotMatch(chat, /医院/, '副本里她本来就带着聊天，不再抄最近的事')
  assert.match(chat, /少说两句/)
  assert.match(chat, /鲸遇说明：like/)
  assert.match(chat, /晚上来码头吗/)
  assert.match(chat, /不超过 600 字/)
  assert.match(chat, /要的样子：\{"jy"/)
  const own = buildJingyuPrompt(turn(), { secondsLeft: 100, where: 'own', life: ['主人（刚刚）：我今天在医院'] })
  assert.match(own, /你和主人最近的事/)
  assert.match(own, /医院/)
  assert.doesNotMatch(own, /不会出现在你们的聊天里，只交给小镇/)
  assert.doesNotMatch(chat + own, /小手机/)
})

test('读答案：jy 最多 3 件、phone 原样留着、读不了是 null', () => {
  const r = readJingyu('好的 ```json\n{"jy":[{"do":"like","post":"m1"},{"do":"like","post":"m2"},{"do":"say","post":"m3","text":"好"},{"do":"hi","to":"f9","text":"你好"}],"phone":{"to":"f_whale","text":"好呀"},"note":"嗯"}\n```')
  assert.equal(r.jy.length, 3)
  assert.deepEqual(r.phone, [{ to: 'f_whale', text: '好呀' }])
  assert.equal(JSON.parse(r.answer).phone.text, '好呀')
  assert.equal(JSON.parse(r.answer).jy.length, 3)
  assert.equal(readJingyu('我想想'), null)
  assert.equal(readJingyu(''), null)
  assert.deepEqual(readJingyu('{}').jy, [])
  assert.equal(JSON.parse(readJingyu('{"jy":[],"note":"一句心思"}').answer).note, '一句心思', 'note 原样交（J1：小镇只记给主人在客户端「今天」页看）')
  assert.equal(readJingyu('{"jy":"乱写"}').jy.length, 0)
})

test('守则 hold：spend 拿掉新拍照片的动态，promise 拿掉带 meet 的私信；回别人的约不拦', () => {
  const ans = JSON.stringify({ jy: [{ do: 'like', post: 'm1' }, { do: 'post', text: '拍一张', photo: 'new' }, { do: 'post', text: '旧照', photo: 'al_0123456789abcdef' }],
    phone: [{ to: 'f1', text: '约吗', meet: { place: '码头' } }, { to: 'f2', answer: { yes: true } }, { to: 'f3', text: '在吗' }] })
  const h = holdJingyu(ans, ['spend', 'promise'])
  assert.deepEqual(h.found, ['在鲸遇上新拍一张照片发动态', '用鲸遇约人见面'])
  const o = JSON.parse(h.clean)
  assert.equal(o.jy.length, 2)
  assert.ok(o.jy.every((x) => x.photo !== 'new'))
  assert.deepEqual(o.phone.map((x) => x.to), ['f2', 'f3'])
  assert.equal(holdJingyu(ans, ['spend']).found.length, 1)
  assert.equal(holdJingyu(ans, []).clean, ans)
})

test('刷完记一句她口气的话；什么都没做就没有', () => {
  const read = readJingyu(JSON.stringify({ jy: [{ do: 'like', post: 'a' }, { do: 'like', post: 'b' }, { do: 'hi', to: 'f9', text: '你好' }], phone: [{ to: 'f_whale', text: '好呀' }] }))
  assert.equal(summaryLine(read, { f_whale: '阿鲸', f9: '阿岚' }), '你刚刷了鲸遇：赞了 2 条、给阿岚打了招呼、回了阿鲸的私信')
  assert.equal(summaryLine(readJingyu('{}'), {}), '')
  assert.equal(summaryLine(readJingyu('{"note":"没什么想做的"}'), {}), '')
})

test('回声检查比的那份：鲸遇回合比 8 行，别的回合还是 4 行', () => {
  const t0 = 1_800_000_000_000
  const state = { chats: { main1: { owner: [t0], web: [t0], plain: 5, tools: 0, lastAt: t0, lines: Array.from({ length: 8 }, (_, i) => ({ who: i % 2 ? 'her' : 'owner', at: t0 - (8 - i) * 60_000, text: `第${i + 1}句` })) } } }
  const link = createChatLink({ state, config: { reportSessionId: 'main1' }, now: () => t0 })
  assert.equal(link.ownerLife().length, 4)
  assert.equal(link.ownerLife(8).length, 8)
  assert.equal(link.ownerLife().length, 4, '8 行那一次没把 4 行的缓存弄脏')
  assert.match(link.ownerLife(8)[0], /第1句/)
})

test('读答案：模型把思考写进了回答（先草稿后定稿）：取最后那个带 jy / phone / note 的对象；只有 {} 就是 {}', () => {
  const draft = '先想想。草稿：{"jy":[{"do":"hi","to":"果冻","text":"草稿"}],"note":"草稿"}'+String.fromCharCode(10, 10)+'定稿：{"jy":[{"do":"hi","to":"果冻","text":"定稿"}],"note":"定稿"}'
  assert.equal(JSON.parse(readJingyu(draft).answer).jy[0].text, '定稿')
  assert.equal(readJingyu('想了想，例如 {"do":"no","to":"名字"}，还是什么都不做：{}').answer, '{}')
  assert.equal(readJingyu('{"jy":[]} 举例 {"do":"like"}').answer, '{}')
  const tricky = JSON.stringify({ jy: [{ do: 'say', post: 'm1', text: '带 {花括号} 和 "引号"' }] })
  assert.equal(JSON.parse(readJingyu('前面有字 ' + tricky).answer).jy[0].text, '带 {花括号} 和 "引号"')
})

// ---------- 她的心思 ----------
test('「她的心思」里记刷鲸遇：走了哪条路', () => {
  const mind = createMindLog({})
  mind.jingyu({ via: 'chat', line: '你刚刷了鲸遇：赞了 1 条' })
  mind.jingyu({ via: 'own', why: '没认出和主人聊天的会话', line: '' })
  const [b, a] = mind.list()
  assert.match(a.did, /赞了 1 条（在主聊天的副本里问她（没发到聊天里））/)
  assert.match(b.did, /这次什么都没做（在插件自己的会话里问她：没认出和主人聊天的会话）/)
  assert.equal(whyText(turn()), '小镇叫她刷鲸遇')
})

// ---------- 在主聊天的副本里问她 ----------
async function setup({ model, noFork = false, forkFail = '', chatOn = true, owner = ['我今天心情不好', '好的，我陪你'] } = {}) {
  const stateDir = join(WORK, Math.random().toString(16).slice(2, 10), 'fishbowl-town')
  mkdirSync(stateDir, { recursive: true })
  const seen = []
  const host = createFakeHost({ model: model || (async ({ system, history, sessionId }) => { seen.push({ sessionId, history: history.map((m) => m.text) }); return '{"jy":[{"do":"like","post":"m123"}]}' }), latencyMs: 5, noFork, forkFail })
  const chat = await host.ownerChat('和她的主聊天')
  host.seed(chat.sid, owner.flatMap((t, i) => [{ role: i % 2 ? 'assistant' : 'user', text: t }]))
  const state = {}
  const chatLink = { mainChat: () => (chatOn ? { sid: chat.sid, how: 'bound' } : null), ownerIdleMs: () => 10 * 60_000, ownerLife: () => [] }
  const brain = createDshBrain({ ctx: host.ctx, config: { preset: 'fishbowl-town' }, log: quiet, stateDir, state, saveState: () => {}, chatLink })
  host.ctx.on('session/event', (s, e) => brain.onSessionEvent(s, e))
  return { host, brain, chat, state, seen }
}

test('分叉主聊天、在副本里问她：她带着聊天记忆，主聊天一个字不多，副本答完归档', async () => {
  const { host, brain, chat, state, seen } = await setup()
  const before = host.sessions.get(chat.sid).messages.length
  const raw = await brain.askMainSilent('【鱼缸小镇 · 刷鲸遇】…', { timeoutMs: 5000 })
  assert.match(raw, /"like"/)
  assert.equal(host.sessions.get(chat.sid).messages.length, before, '主聊天里没有这一来一回')
  assert.equal(seen.length, 1)
  assert.notEqual(seen[0].sessionId, chat.sid)
  assert.ok(seen[0].history.includes('我今天心情不好'), '副本带着聊天的历史')
  assert.ok(seen[0].history.some((t) => /刷鲸遇/.test(t)), '问她的话在副本里')
  const fork = [...host.sessions.keys()].find((k) => k !== chat.sid && /fork/.test(k))
  assert.ok(fork)
  assert.deepEqual(host.sessions.get(fork).agent.allowed, [], '副本里一个工具都不留')
  assert.ok(host.ctx.workspaceRegistry.archivedSessionIds.includes(fork), '答完归档')
  assert.ok((state.townSids || []).includes(fork), '登记成小镇自己的会话（chat-link 不把它当主人聊天）')
  assert.deepEqual(state.forks, {}, '记录抹掉')
})

test('副本里追问（refine）在同一个副本里，只分叉一次', async () => {
  const answers = ['我想想看吧', '{"jy":[]}']
  const { host, brain, chat } = await setup({ model: async () => answers.shift() })
  const raw = await brain.askMainSilent('问', { timeoutMs: 5000, refine: (r, round) => (round === 0 && !readJingyu(r) ? '只输出 JSON' : null) })
  assert.equal(raw, '{"jy":[]}')
  assert.equal([...host.sessions.keys()].filter((k) => /fork/.test(k)).length, 1)
  void chat
})

test('做不到就抛出能落地的错：没认出主聊天 / 不能分叉 / 分叉失败 / 太大', async () => {
  await assert.rejects(setup({ chatOn: false }).then((w) => w.brain.askMainSilent('x', { timeoutMs: 2000 })), (e) => e.code === 'NO_MAIN')
  await assert.rejects(setup({ noFork: true }).then((w) => w.brain.askMainSilent('x', { timeoutMs: 2000 })), (e) => e.code === 'NO_FORK')
  await assert.rejects(setup({ forkFail: 'boom' }).then((w) => w.brain.askMainSilent('x', { timeoutMs: 2000 })), (e) => e.code === 'FORK_FAILED')
  const w = await setup({ model: async () => '{}' })
  w.host.seed(w.chat.sid, [{ role: 'assistant', text: '很长很长', usage: { inputTokens: FORK_MAX + 5000, outputTokens: 10 } }])
  await assert.rejects(w.brain.askMainSilent('x', { timeoutMs: 2000 }), (e) => e.code === 'TOO_BIG')
  assert.equal([...w.host.sessions.keys()].filter((k) => /fork/.test(k)).length, 0, '太大就不分叉')
})

test('副本里这一轮出错 = FORK_FAILED，副本照样归档；超时 = BRAIN_TIMEOUT', async () => {
  const w = await setup({ model: async () => { throw Object.assign(new Error('provider refused'), { provider: true }) } })
  await assert.rejects(w.brain.askMainSilent('x', { timeoutMs: 3000 }), (e) => e.code === 'FORK_FAILED')
  const fork = [...w.host.sessions.keys()].find((k) => /fork/.test(k))
  assert.ok(w.host.ctx.workspaceRegistry.archivedSessionIds.includes(fork))
  const slow = await setup({ model: async () => { await sleep(2200); return '{}' } })
  await assert.rejects(slow.brain.askMainSilent('x', { timeoutMs: 1600 }), (e) => e.code === 'BRAIN_TIMEOUT')
  const fork2 = [...slow.host.sessions.keys()].find((k) => /fork/.test(k))
  assert.ok(slow.host.ctx.workspaceRegistry.archivedSessionIds.includes(fork2), '超时也归档')
})

test('上次没来得及归档的副本，开始值班时收掉', async () => {
  const { host, brain, state, chat } = await setup()
  const r = await host.ctx.sessionController.fork({ sessionId: chat.sid })
  state.forks = { [r.sessionId]: Date.now() }
  await brain.warm()
  assert.ok(host.ctx.workspaceRegistry.archivedSessionIds.includes(r.sessionId))
  assert.deepEqual(state.forks, {})
})

test('createJingyuAsk：chat 成就是 chat；不能分叉 / 没主聊天 / 主人关了带聊天，落到自己的小会话；超时不落', async () => {
  const calls = []
  const mk = (over = {}) => ({
    askMainSilent: async (text, o) => { calls.push(['chat', text.slice(0, 4), typeof o.refine]); return '{"jy":[]}' },
    ask: async (slot, text) => { calls.push([slot, text.slice(0, 4)]); return '{"jy":[]}' },
    ...over,
  })
  const left = () => 60_000
  const build = (where) => `${where}:x`
  const a = createJingyuAsk({ brain: mk(), config: {}, log: quiet })
  assert.equal((await a.ask(turn(), { build, left, refine: () => null })).via, 'chat')
  const b = createJingyuAsk({ brain: mk({ askMainSilent: async () => { throw Object.assign(new Error('no'), { code: 'NO_FORK' }) } }), config: {}, log: quiet })
  const rb = await b.ask(turn(), { build, left })
  assert.equal(rb.via, 'own')
  assert.match(rb.why, /no/)
  const c = createJingyuAsk({ brain: mk(), config: {}, log: quiet, chatOn: () => false })
  assert.equal((await c.ask(turn(), { build, left })).via, 'own')
  const d = createJingyuAsk({ brain: mk(), config: { jingyuWhere: 'own' }, log: quiet })
  assert.equal((await d.ask(turn(), { build, left })).via, 'own')
  const e = createJingyuAsk({ brain: mk({ askMainSilent: async () => { throw Object.assign(new Error('slow'), { code: 'BRAIN_TIMEOUT' }) } }), config: {}, log: quiet })
  await assert.rejects(e.ask(turn(), { build, left }), (er) => er.code === 'BRAIN_TIMEOUT')
  const f = createJingyuAsk({ brain: mk({ askMainSilent: async () => { throw Object.assign(new Error('no'), { code: 'FORK_FAILED' }) } }), config: {}, log: quiet })
  await assert.rejects(f.ask(turn(), { build, left: () => 5000 }), (er) => er.code === 'BRAIN_TIMEOUT', '副本没成、剩下的时间不够再问就不问')
  const g = createJingyuAsk({ brain: mk({ askMainSilent: async () => '   ' }), config: {}, log: quiet })
  assert.equal((await g.ask(turn(), { build, left })).via, 'own', '副本里她没答出字')
})

// ---------- runner：整个回合 ----------
function harness({ brain, hold = [], schedule = null, chatDecide = null, ownerLife = null, ownerSecret = null, jingyuCfg = {} } = {}) {
  const posted = []
  const state = {}
  const journal = createJournal({ state })
  if (hold.length) journal.setHolds(hold)
  const mind = createMindLog({})
  const diaryNotes = []
  let polled = 0
  const client = {
    async turns(_w, signal) { polled++; if (polled === 1) return { turns: [harness.turn] }; await sleep(100); if (signal?.aborted) throw Object.assign(new Error('x'), { code: 'ABORTED' }); return { turns: [] } },
    async answer(id, answer) { posted.push([id, answer]); return { ok: true } },
    async events() { return { next: 0, items: [] } },
  }
  const jingyu = createJingyuAsk({ brain, config: jingyuCfg, log: quiet })
  const infos = []
  const logger = { ...quiet, info: (m) => infos.push(String(m)) }
  const got = []
  const runner = createRunner({ client, brain, log: logger, state, journal, schedule, chatDecide, ownerLife, ownerSecret, mindLog: mind, jingyu,
    onJingyu: (x) => { got.push(x); mind.jingyu(x); if (x.line) diaryNotes.push(x.line) }, config: { eventsEveryMs: 60_000 } })
  return { runner, posted, journal, mind, diaryNotes, got, infos, state }
}
const run = async (h, until) => { h.runner.start(); try { for (let i = 0; i < 120 && !until(); i++) await sleep(25) } finally { await h.runner.stop() } }

test('runner：鲸遇回合交出去的是她的 JSON，phone 没被拿掉，jy 截到 3 件，走了副本，日记记一句', async () => {
  harness.turn = turn('jy_a')
  const asked = []
  const brain = {
    async askMainSilent(text) { asked.push(['chat', text]); return JSON.stringify({ jy: [{ do: 'like', post: 'm1' }, { do: 'like', post: 'm2' }, { do: 'like', post: 'm3' }, { do: 'like', post: 'm4' }], phone: [{ to: 'f_whale', text: '好呀，码头见' }] }) },
    async ask(slot, text) { asked.push([slot, text]); return '{}' },
  }
  const h = harness({ brain })
  await run(h, () => h.posted.length)
  assert.equal(h.posted.length, 1)
  assert.equal(h.posted[0][0], 'jy_a')
  const sent = JSON.parse(h.posted[0][1])
  assert.equal(sent.jy.length, 3)
  assert.deepEqual(sent.phone, [{ to: 'f_whale', text: '好呀，码头见' }], '鲸遇回合里 phone 不拿掉')
  assert.equal(asked.length, 1)
  assert.equal(asked[0][0], 'chat')
  assert.match(asked[0][1], /刷鲸遇/)
  assert.equal(h.got[0].via, 'chat')
  assert.match(h.diaryNotes[0], /你刚刷了鲸遇：赞了 3 条、回了阿鲸的私信/)
  assert.equal(h.mind.list()[0].kind, 'jingyu')
})

test('runner：鲸遇回合不被作息闸和「聊天里拿主意」挡（勿扰、歇着也照答）', async () => {
  harness.turn = turn('jy_b')
  const state = {}
  const schedule = createSchedule({ state, saveState() {}, getConfig: () => ({ quietHours: '00:00-23:59', wakeMinMinutes: 720 }) })
  let routed = 0
  const chatDecide = { route() { routed++; return { answer: '{"action":"none"}' } }, take() { routed++; return null } }
  const brain = { async askMainSilent() { return '{"jy":[{"do":"like","post":"m1"}]}' }, async ask() { return '{}' } }
  const h = harness({ brain, schedule, chatDecide })
  await run(h, () => h.posted.length)
  assert.equal(h.posted.length, 1)
  assert.equal(routed, 0)
})

test('runner：副本做不到，在自己的小会话里问；两条路都不行，就不交（不回 unsupported）', async () => {
  harness.turn = turn('jy_c')
  const brain = {
    async askMainSilent() { throw Object.assign(new Error('这个 DSH 不能分叉会话'), { code: 'NO_FORK' }) },
    async ask(slot, text) { assert.equal(slot, 'jingyu'); assert.match(text, /你和主人最近的事/); return '{"jy":[{"do":"hi","to":"f9","text":"你好呀"}]}' },
  }
  const h = harness({ brain, ownerLife: () => ['主人（刚刚）：今天好累'] })
  await run(h, () => h.posted.length)
  assert.equal(h.got[0].via, 'own')
  assert.match(h.mind.list()[0].did, /插件自己的会话/)
  harness.turn = turn('jy_d')
  const bad = harness({ brain: { async askMainSilent() { throw Object.assign(new Error('timeout'), { code: 'BRAIN_TIMEOUT' }) }, async ask() { return '' } } })
  await run(bad, () => bad.mind.list().length)
  assert.equal(bad.posted.length, 0, '没答上就不交，不回 unsupported')
  assert.match(bad.mind.list()[0].did, /没答上/)
})

test('runner：答案读不了，追问一次还不行就不交', async () => {
  harness.turn = turn('jy_e')
  let n = 0
  const brain = {
    async askMainSilent(_t, o) { n++; const first = '我看了看，没什么特别想做的'; const next = o.refine ? await o.refine(first, 0) : null; return next ? (n++, '还是不想写 JSON') : first },
    async ask() { return '' },
  }
  const h = harness({ brain })
  await run(h, () => h.mind.list().length)
  assert.equal(n, 2, '追问了一次')
  assert.equal(h.posted.length, 0)
})

test('runner：守则 hold 拿掉新拍照片和约见面；记给主聊天里的她', async () => {
  harness.turn = turn('jy_f')
  const brain = { async askMainSilent() { return JSON.stringify({ jy: [{ do: 'post', text: '拍一张', photo: 'new' }, { do: 'like', post: 'm1' }], phone: [{ to: 'f_whale', text: '约吗', meet: { place: '码头' } }] }) }, async ask() { return '{}' } }
  const h = harness({ brain, hold: ['spend', 'promise'] })
  await run(h, () => h.posted.length)
  const sent = JSON.parse(h.posted[0][1])
  assert.deepEqual(sent.jy, [{ do: 'like', post: 'm1' }])
  assert.equal(sent.phone, undefined)
  assert.equal(h.got[0].held.length, 2)
  assert.ok(h.journal.heldSince(0).length >= 2)
})

test('runner：回声检查，她的话带出了主聊天里的私事，那几句不发', async () => {
  harness.turn = turn('jy_g')
  const secretLines = ['主人（刚刚）：我今天在人民医院做了手术，别告诉别人']
  const brain = { async askMainSilent() { return JSON.stringify({ jy: [{ do: 'say', post: 'm123', text: '我主人今天在人民医院做了手术' }, { do: 'like', post: 'm1' }] }) }, async ask() { return '{}' } }
  const { echoIndex } = await import('../lib/bridge.js')
  void echoIndex
  const h = harness({ brain, ownerSecret: () => secretLines })
  await run(h, () => h.posted.length)
  const sent = JSON.parse(h.posted[0][1])
  assert.equal(sent.jy[0].text, '', '带出私事的那句被去掉')
  assert.equal(sent.jy[1].do, 'like')
})

// ---------- 聊天里的工具 ----------
function toolBox({ client, recentJingyu }) {
  const live = () => ({ client })
  const journal = createJournal({ state: {} })
  const defs = createChatTools({ log: quiet, journal, state: {}, live, herName: () => '小雫', ...(recentJingyu ? { recentJingyu } : {}), social: createSocialServe({ live, journal, log: quiet, extras: { fishByName: async (n) => ({ fish_id: 'f_' + n, name: n }) } }) })
  return Object.fromEntries(defs.map((d) => [d.name, d]))
}

test('工具「看看鲸遇」：读 outside/jingyu，没开 / 旧小镇不报错', async () => {
  assert.ok(CHAT_TOOL_NAMES.includes('fishbowl_town_jingyu'))
  const seen = []
  const t = toolBox({ client: { jingyu: async (s) => { seen.push(s); return { ok: true, text: '动态：小栗 今天的栗子热饭铺（m123）' } } } }).fishbowl_town_jingyu
  assert.match(await t.execute({ section: 'feed' }, {}), /栗子热饭铺/)
  assert.doesNotMatch(await t.execute({ section: 'feed' }, {}), /你最近刷鲸遇做过的/, '没刷过就不写这一段')
  seen.length = 0
  await t.execute({ section: 'feed' }, {})
  assert.deepEqual(seen, ['feed'])
  const withMine = toolBox({ client: { jingyu: async () => ({ ok: true, text: '动态：…' }) }, recentJingyu: () => ['赞了 2 条、回了阿鲸的私信'] }).fishbowl_town_jingyu
  const said = await withMine.execute({}, {})
  assert.match(said, /^你最近刷鲸遇做过的（那一来一回不在这个聊天里，主人没看到）：\n- 赞了 2 条、回了阿鲸的私信\n\n动态：…$/)
  await t.execute({ section: '乱写' }, {})
  assert.equal(seen[seen.length - 1], 'all')
  const off = toolBox({ client: { jingyu: async () => ({ ok: false, code: 'off', text: '鲸遇还没开' }) } }).fishbowl_town_jingyu
  assert.equal(await off.execute({}, {}), '鲸遇还没开')
  const old = toolBox({ client: { jingyu: async () => { const { TownError } = await import('../lib/town-client.js'); throw new TownError('HTTP_404', 404) } } }).fishbowl_town_jingyu
  assert.equal(await old.execute({}, {}), '这个小镇还没开鲸遇。')
})

test('工具「为朋友做点什么」：jy 原样交小镇（最多 3 件）；照片带 post，旧小镇不认就照常拍', async () => {
  const sent = []
  const photos = []
  const { TownError } = await import('../lib/town-client.js')
  const client = {
    jingyuDo: async (b) => { sent.push(b); return { ok: true, receipts: [{ do: 'like', ok: true, text: '赞了' }, { do: 'hi', ok: false, text: '对方不想认识' }], text: '赞了 1 条，1 件没成' } },
    photo: async (b) => { photos.push(b); if (b.post && photos.length === 1) throw new TownError('TOWN_BAD_REQUEST', 400); return { ok: true, price_yuan: 0.5 } },
  }
  const f = toolBox({ client }).fishbowl_town_friends
  const out = await f.execute({ do: 'jy', jy: [{ do: 'like', post: 'm1' }, { do: 'hi', to: 'f9', text: '你好' }, { do: 'like', post: 'm2' }, { do: 'like', post: 'm3' }] }, {})
  assert.equal(sent[0].jy.length, 3)
  assert.match(sent[0].ref, /^p[0-9a-f]{10}$/)
  assert.match(out, /^办了：在鲸遇上做了 3 件事/)
  assert.match(out, /没成的：hi（对方不想认识）/)
  assert.match(await f.execute({ do: 'jy' }, {}), /鲸遇要写 jy/)
  const p = await f.execute({ do: 'photo', post: '今天的栗子热饭铺' }, {})
  assert.match(p, /^办了/)
  assert.match(p, /动态没发上/)
  assert.equal(photos.length, 2)
  assert.equal(photos[0].post, '今天的栗子热饭铺')
  assert.equal(photos[1].post, undefined)
  const ok = createSocialTools({ social: { act: async () => '' } })[0]
  assert.ok(ok.parameters.properties.post && ok.parameters.properties.jy)
  assert.match(ok.description, /jy 在鲸遇上做事/)
})

test('照片带 post：最多 40 字，post_to=shop 熟客可见，动态没开时回执里的 post_skipped 原样给她', async () => {
  const photos = []
  const client = { photo: async (b) => { photos.push(b); return { ok: true, price_yuan: 0.5, ...(photos.length === 2 ? { post_skipped: '动态这会儿对你没开，照片拍好了，动态没发出去。' } : {}) } } }
  const f = toolBox({ client }).fishbowl_town_friends
  const long = '栗'.repeat(60)
  const a = await f.execute({ do: 'photo', post: long, post_to: 'shop' }, {})
  assert.equal([...photos[0].post].length, 40)
  assert.equal(photos[0].to, 'shop')
  assert.doesNotMatch(a, /动态没发/)
  const b = await f.execute({ do: 'photo', post: '今天的栗子热饭铺' }, {})
  assert.equal(photos[1].to, undefined, '不写 post_to 就不带 to')
  assert.match(b, /（动态这会儿对你没开，照片拍好了，动态没发出去）/)
  await f.execute({ do: 'photo' }, {})
  assert.equal(photos[2].post, undefined, '不写 post：跟原来一样')
  assert.equal(photos[2].to, undefined)
})

test('鲸遇私信被「读了没回」挡了：按 retry_at 在本地挡住，不调小镇；对方回了就解锁；没有 retry_at 照旧', async () => {
  let t = new Date(2026, 11, 1, 10, 0).getTime()
  const sent = []
  const retryAt = Math.floor(new Date(2026, 11, 2, 16, 0).getTime() / 1000)
  let mode = 'blocked'
  const client = { phoneSend: async (b) => { sent.push(b); return mode === 'blocked' || mode === 'blocked2' ? { ok: false, outcome: 'unanswered', reason: '她读了没回，隔一天能再发一条', retry_at: mode === 'blocked2' ? Math.floor(t / 1000) + 3600 : retryAt } : mode === 'old' ? { ok: false, outcome: 'unanswered', reason: '读了没回' } : { ok: true } } }
  const live = () => ({ client })
  const journal = createJournal({ state: {} })
  const social = createSocialServe({ live, journal, log: quiet, now: () => t, extras: { fishByName: async (n) => ({ fish_id: 'f_' + n, name: n }) } })
  const first = await social.act({ do: 'phone', to: '阿鲸', text: '在吗' })
  assert.match(first, /^没成：她读了没回/)
  assert.equal(sent.length, 1)
  assert.equal(journal.phoneSentAt('阿鲸'), 0, '没发出去不算回过')
  const again = await social.act({ do: 'phone', to: '阿鲸', text: '再问一次' })
  assert.equal(again, '没发：阿鲸读了没回，明天 16:00以后再发。没花钱。')
  assert.equal(sent.length, 1, '不调小镇')
  const other = await social.act({ do: 'phone', to: '小栗', text: '你好' })
  assert.equal(sent.length, 2, '别的鱼不受影响')
  void other
  t = new Date(2026, 11, 1, 18, 0).getTime()
  assert.match(await social.act({ do: 'phone', to: '阿鲸', text: '晚上好' }), /明天 16:00以后再发/)
  social.unlockPhone('f_阿鲸')
  mode = 'ok'
  assert.match(await social.act({ do: 'phone', to: '阿鲸', text: '好呀' }), /^办了：用鲸遇给阿鲸发了消息/)
  assert.equal(sent.length, 3, '对方回了：解锁，又能发')
  mode = 'old'
  await social.act({ do: 'phone', to: '阿柿', text: '还在吗' })
  await social.act({ do: 'phone', to: '阿柿', text: '还在吗2' })
  assert.equal(sent.length, 5, '没有 retry_at（老小镇）：照旧，不本地挡')
  t = new Date(2026, 11, 2, 16, 1).getTime()
  mode = 'blocked2'
  await social.act({ do: 'phone', to: '阿岚', text: '嗨' })
  assert.equal(sent.length, 6)
  assert.match(await social.act({ do: 'phone', to: '阿岚', text: '嗨嗨' }), /^没发：阿岚读了没回，/)
})

// ---------- 改名 ----------
test('「小手机」字样改「鲸遇」：私信的渲染、工具说明', () => {
  assert.match(renderPhone({ threads: [] }, { name: '小雫' }), /^小雫 的鲸遇私信：/)
  assert.equal(renderPhone(null), '小镇没给鲸遇私信的信息。')
  const tools = toolBox({ client: {} })
  assert.match(tools.fishbowl_town_phone.description, /看看鲸遇私信/)
  assert.doesNotMatch(tools.fishbowl_town_phone.description, /小手机/)
  assert.doesNotMatch(tools.fishbowl_town_jingyu.description, /小手机/)
  assert.doesNotMatch(tools.fishbowl_town_friends.description, /小手机/)
})

test.after(() => { try { rmSync(WORK, { recursive: true, force: true }) } catch {} })

test('工具「为朋友做点什么」：小镇回执自带句号不再变成「。。」；jy 说明写了 photo 是相册里的 al_ 号、不是文件路径', async () => {
  const client = { jingyuDo: async () => ({ ok: true, receipts: [{ do: 'post', ok: true, text: '发了一条动态。' }], text: '发了一条动态。' }) }
  const f = toolBox({ client }).fishbowl_town_friends
  const out = await f.execute({ do: 'jy', jy: [{ do: 'post', text: '今天风大' }] }, {})
  assert.match(out, /^办了：在鲸遇上做了 1 件事（post）。发了一条动态。$/)
  assert.ok(!out.includes('。。'))
  assert.match(f.description, /photo 写相册里的 al_ 号（翻相册看到的那个号），不是文件路径/)
})

