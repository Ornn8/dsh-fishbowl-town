// 0.9.29（12-06 B11）：
// 1. treat_ask、带着请客邀请的 world 或 pulled 唤醒统一进急事（role: 'rules'），不被 120 分钟思考锁推迟，也不误说「你刚才说要去小镇」；
// 2. 有明确目标的 pulled（仅待办打算或主人托话，与 AstrBot 一致不认 pins）直接走 role: 'pull'；无目标启动空拉仍照旧；
// 3. /town jingyu（/town 鲸遇）改走真正的鲸遇摘要口 GET outside/jingyu（不再指旧 phone 私信口），/town phone 照旧。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createChatDecide, decidedLine, hasPullTarget } from '../lib/chat-decide.js'
import { createSchedule, hasTreatAsk } from '../lib/schedule.js'
import { createJournal } from '../lib/journal.js'
import { renderJingyu } from '../lib/extras.js'
import { createFakeHost } from './fake-dsh-host.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'urgent-jingyu-0929')
const CODE = 'fbo_' + 'u'.repeat(32)
const log = { info() {}, warn() {}, debug() {}, error() {} }

const makeTurn = (id, reasons, userContent = '码头上有人在泡水。') => ({
  turn_id: id,
  kind: 'agency',
  deadline: Date.now() / 1000 + 25,
  packet: {
    purpose: 'agency',
    reasons,
    messages: [
      { role: 'system', content: '拿主意的规则' },
      { role: 'user', content: userContent },
    ],
    reply: { format: 'json', hint: '{"action":"none"}', max_chars: 400 },
  },
})

function mkDecide({ t = 1_800_000_000_000 } = {}) {
  const state = { chatDecideAt: t - 10 * 60_000 } // 刚问过 10 分钟（在 120 分钟锁内）
  const journal = createJournal({ state, now: () => t })
  const brain = { async ask() { return '嗯' } }
  const chatLink = { mainChat: () => ({ sid: 'main-1', how: 'bound' }), ownerIdleMs: () => 10 * 60_000 }
  const decide = createChatDecide({ brain, chatLink, journal, log, config: {}, state, now: () => t })
  return { state, journal, decide }
}

test('0.9.29+ package.json version is 0.9.30', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(/^0\.9\.\d+$/.test(pkg.version) && Number(pkg.version.split('.')[2]) >= 30, pkg.version) // 0.9.33：只要求不低于这一版（以前每发一版都得改白名单）
})

test('0.9.29 treat_ask and live world+treat wake bypass 120m thinking lock -> role rules', () => {
  const { decide } = mkDecide()
  assert.deepEqual(decide.route(makeTurn('t1', ['treat_ask'])), { role: 'rules' })

  const treatPacket = JSON.stringify({ 等你回: ['阿鲸请你去「热饭铺」吃热饭（去写 {"do":"treat_ok","from":"阿鲸"}）'] })
  assert.equal(hasTreatAsk(makeTurn('t2', ['world', 'wake'], treatPacket)), true)
  assert.deepEqual(decide.route(makeTurn('t2', ['world', 'wake'], treatPacket)), { role: 'rules' })

  // 没有请客邀请的普通 world 仍按原有逻辑走（在 120 分钟锁内不走 rules）
  const plainWorld = makeTurn('t3', ['world'], JSON.stringify({ 主题镇: { 附近: ['广场'] } }))
  assert.equal(hasTreatAsk(plainWorld), false)
  assert.ok(decide.route(plainWorld).answer)
})

test('0.9.29 schedule.skip wakes resting fish for treat_ask and world+treat', () => {
  const now = 1_800_000_000_000
  const state = { wake: { at: now + 60 * 60_000, doing: '歇一会儿', lastAsk: now - 30 * 60_000 } }
  const sch = createSchedule({ state, now: () => now })
  assert.equal(sch.skip(makeTurn('s1', ['treat_ask'])), null)
  assert.equal(sch.skip(makeTurn('s2', ['world'], '有鱼请你去「茶铺」喝茶')), null)
  assert.ok(sch.skip(makeTurn('s3', ['world'], '码头上很安静')), 'ordinary world still respects rest')
})

test('0.9.29 pulled with treat invite routes to rules (never pull wording), while pull stays for wish/errand only', () => {
  const { decide, journal } = mkDecide()
  // 1. 无目标启动空拉：照旧交给聊天思考/等待（不破坏原有契约）
  const bare = makeTurn('p0', ['pulled', 'table'], '码头上有人在泡水。')
  assert.equal(hasPullTarget(bare, journal), false)
  assert.ok(decide.route(bare).answer)

  // 2. 包里带请客邀请的 pulled：排在 pull 之前走 rules，不误报「你刚才说要去小镇」
  const treatPull = makeTurn('p1', ['pulled', 'wake'], '小柒请你去「面馆」吃面（treat_ok）')
  assert.equal(hasPullTarget(treatPull, journal), false)
  const rTreat = decide.route(treatPull)
  assert.deepEqual(rTreat, { role: 'rules' })
  const line = decidedLine(rTreat.role, { action: 'none', plan: { doing: '应约去面馆' } })
  assert.match(line, /有件事要马上回/)
  assert.doesNotMatch(line, /你刚才说要去小镇/)

  // 3. 仅有 pins 但无待办打算、无主人托话的 pulled：与 AstrBot 一致不触发 pull
  journal.pin('刚给热饭铺补了面粉', { etaMin: 10 })
  assert.equal(hasPullTarget(bare, journal), false)
  assert.ok(decide.route(bare).answer)

  // 4. 包里带主人托话/答应主人的事的 pulled：走 pull
  const errandPull = makeTurn('p2', ['pulled'], '你答应主人的事：去看看面铺')
  assert.equal(hasPullTarget(errandPull, journal), true)
  assert.deepEqual(decide.route(errandPull), { role: 'pull' })

  // 5. 手上有待办打算（非 own）的 pulled：走 pull
  journal.wish('去河边转转', { own: false })
  assert.equal(hasPullTarget(bare, journal), true)
  assert.deepEqual(decide.route(bare), { role: 'pull' })
})

test('0.9.29 renderJingyu formats head, recent, text, and off state cleanly', () => {
  const txt = renderJingyu({ ok: true, text: '动态：阿鲸发了一张码头合影' }, { name: '小雫', head: '一天刷 10 次鲸遇', recent: ['给阿鲸点了赞'] })
  assert.match(txt, /一天刷 10 次鲸遇/)
  assert.match(txt, /给阿鲸点了赞/)
  assert.match(txt, /阿鲸发了一张码头合影/)
  assert.match(renderJingyu({ ok: false, text: '鲸遇暂未开启' }), /鲸遇暂未开启/)
})

test('0.9.29 /town jingyu calls GET outside/jingyu (not /phone), while /town phone still calls /phone', { timeout: 30_000 }, async (t) => {
  rmSync(WORK, { recursive: true, force: true })
  const hits = []
  const town = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname.replace('/town/api/outside/', '')
    res.setHeader('content-type', 'application/json')
    const json = (o, code = 200) => { res.statusCode = code; res.end(JSON.stringify(o)) }
    if (req.headers.authorization !== 'Bearer ' + CODE) return json({ error: 'TOWN_OUTSIDE_CODE' }, 401)
    hits.push(`${req.method} ${path}${url.search}`)
    if (req.method === 'GET' && path === 'status') return json({ fish_id: 'f_xue', town_name: '小雫', state: 'ready', outside_state: 'in_town' })
    if (req.method === 'GET' && path === 'jingyu') {
      const sec = url.searchParams.get('section') || 'all'
      return json({ ok: true, on: true, text: `【鲸遇摘要:${sec}】动态 2 条：阿鲸晒了码头晚霞；招呼 1 条` })
    }
    if (req.method === 'GET' && path === 'phone') {
      return json({ ok: true, threads: [{ with: [{ name: '阿鲸' }], messages: [{ name: '阿鲸', text: '旧私信口内容' }] }] })
    }
    if (req.method === 'GET' && path === 'turns') return new Promise((r) => setTimeout(() => { json({ turns: [] }); r() }, 200))
    if (req.method === 'GET' && path === 'events') return json({ items: [], next: 0 })
    if (req.method === 'POST' && path === 'settings') return json({ ok: true, settings: {} })
    return json({ ok: true })
  })
  after(() => { town.close(); rmSync(WORK, { recursive: true, force: true }) })
  await new Promise((r) => town.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${town.address().port}/town/api/outside/`
  process.env.DSH_HOME = join(WORK, 'home')
  delete process.env.FISHBOWL_TOWN_CODE
  const dir = join(process.env.DSH_HOME, 'fishbowl-town')
  mkdirSync(dir, { recursive: true })
  const host = createFakeHost({ latencyMs: 5 })
  t.after(() => host.dispose())
  const chat = await host.ownerChat('主聊天')
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ jingyuPerDay: 12, fish: [{ id: '1', code: CODE, base: api, chatSid: chat.sid }] }))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ herName: '小雫', herFishId: 'f_xue', codeTag: createHash('sha256').update(CODE).digest('hex').slice(0, 12) }))
  const plugin = await import('../lib/index.js?' + Math.random())
  plugin.apply(host.ctx, { eventsEverySeconds: 600 })

  const rJy = await host.runCommand('town', 'jingyu', { sessionId: chat.sid })
  assert.equal(rJy.kind, 'success')
  assert.match(rJy.text, /一天刷 12 次鲸遇/)
  assert.match(rJy.text, /【鲸遇摘要:all】/)
  assert.doesNotMatch(rJy.text, /旧私信口内容/)

  const rFeed = await host.runCommand('town', '鲸遇 动态', { sessionId: chat.sid })
  assert.equal(rFeed.kind, 'success')
  assert.match(rFeed.text, /【鲸遇摘要:feed】/)

  const rPhone = await host.runCommand('town', 'phone', { sessionId: chat.sid })
  assert.equal(rPhone.kind, 'success')
  assert.match(rPhone.text, /旧私信口内容/)

  assert.ok(hits.includes('GET jingyu?section=all'), `expected GET jingyu?section=all in ${hits.join(', ')}`)
  assert.ok(hits.includes('GET jingyu?section=feed'), `expected GET jingyu?section=feed in ${hits.join(', ')}`)
  assert.ok(hits.includes('GET phone'), `expected GET phone in ${hits.join(', ')}`)
})
