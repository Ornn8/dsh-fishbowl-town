// 0.9.23 鲸遇：整个插件（apply）接一个小镇（假的 http）和一个假 DSH：
// 开始值班就把「一天刷几次」告诉小镇；小镇发一个 jingyu 回合，她在主聊天的副本里答，answer 里 phone 还在，主聊天一个字没多，副本归档；
// 日记里有一句「你刚刷了鲸遇…」；插件页的设置：默认 10、填 0 按 1 并提示、填 250 不封顶；旧小镇不认 jingyu:N 也不报错。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost } from './fake-dsh-host.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'jingyu-plugin')
const CODE = 'fbo_' + 'j'.repeat(32)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const posted = []
const settingsSeen = []
const kindsSeen = []
let offered = false
const town = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', async () => {
    const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''
    const path = req.url.split('?')[0].replace('/town/api/outside/', '')
    res.setHeader('content-type', 'application/json')
    const json = (o, code = 200) => { res.statusCode = code; res.end(JSON.stringify(o)) }
    if (req.headers.authorization !== 'Bearer ' + CODE) return json({ error: 'TOWN_OUTSIDE_CODE' }, 401)
    if (req.method === 'GET' && path === 'status') return json({ fish_id: 'f_xue', town_name: '小雫', state: 'ready', outside_state: 'in_town' })
    if (req.method === 'GET' && path === 'turns') {
      kindsSeen.push(new URL(req.url, 'http://x').searchParams.get('kinds'))
      if (!offered && req.url.includes('jingyu')) { // 报了 jingyu 才发
        offered = true
        return json({ turns: [{ turn_id: 'ot_jy1', kind: 'jingyu', deadline: Date.now() / 1000 + 120, packet: { ref: 'jy:1', game: 'jingyu', purpose: 'jingyu', as: '小雫', isle: { within_s: 120 },
          messages: [{ role: 'system', content: '鲸遇说明' }, { role: 'user', content: JSON.stringify({ 消息: [{ from: { fish_id: 'f_whale', 名字: '阿鲸' }, text: '晚上来码头吗' }] }) }],
          reply: { format: 'json', hint: '{"jy":[…]}', max_chars: 600 } } }] })
      }
      await sleep(300)
      return json({ turns: [] })
    }
    if (req.method === 'POST' && path.startsWith('turns/')) { posted.push([path.slice(6), JSON.parse(body).answer]); return json({ ok: true }) }
    if (req.method === 'POST' && path === 'settings') {
      const b = JSON.parse(body)
      settingsSeen.push(b)
      return json({ ok: true, settings: {} })
    }
    if (req.method === 'GET' && path === 'events') return json({ items: [], next: 0 })
    res.setHeader('retry-after', '60')
    return json({ error: 'TOWN_RESTARTING', retry_after: 60 }, 503)
  })
})
after(() => { town.close(); rmSync(WORK, { recursive: true, force: true }) })

test('整个插件：jingyu 回合在主聊天的副本里答；一天几次告诉小镇；设置的默认、下限、不封顶', { timeout: 90_000 }, async (t) => {
  rmSync(WORK, { recursive: true, force: true })
  await new Promise((r) => town.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${town.address().port}/town/api/outside/`
  process.env.DSH_HOME = join(WORK, 'home')
  delete process.env.FISHBOWL_TOWN_CODE
  const dir = join(process.env.DSH_HOME, 'fishbowl-town')
  mkdirSync(dir, { recursive: true })
  const asked = []
  const host = createFakeHost({ latencyMs: 5, model: async ({ sessionId, history }) => { asked.push({ sessionId, history: history.map((m) => m.text) }); return '好的\n{"jy":[{"do":"like","post":"m1"}],"phone":[{"to":"f_whale","text":"好呀，码头见"}]}' } })
  t.after(() => host.dispose()) // 断言失败也要把插件停掉，不然它一直在连已经关了的假小镇，整套 node --test 跟着挂住
  const chat = await host.ownerChat('和鱼的主聊天')
  host.seed(chat.sid, [{ role: 'user', text: '今天好累' }, { role: 'assistant', text: '早点休息' }])
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ fish: [{ id: '1', code: CODE, base: api, chatSid: chat.sid }] }))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ herName: '小雫', herFishId: 'f_xue', codeTag: createHash('sha256').update(CODE).digest('hex').slice(0, 12) }))
  const plugin = await import('../lib/index.js?' + Math.random())
  plugin.apply(host.ctx, { eventsEverySeconds: 600 })
  const save = (body) => host.http('/fishbowl-town/save', { method: 'POST', body })
  const getState = async () => (await host.http('/fishbowl-town/state')).json
  const before = host.sessions.get(chat.sid).messages.length
  for (let i = 0; i < 160 && !posted.length; i++) await sleep(50)

  // 取活时报 jingyu:10（默认）；不再走 settings
  assert.ok(kindsSeen.length && kindsSeen.every((k) => k === 'activity,build,jingyu:10'))
  assert.equal(settingsSeen.some((s) => 'jingyu_per_day' in s), false, '一天几次写在 kinds 里，不再 POST settings')
  // 鲸遇回合答了：phone 没拿掉
  assert.equal(posted.length, 1)
  assert.equal(posted[0][0], 'ot_jy1')
  const sent = JSON.parse(posted[0][1])
  assert.deepEqual(sent.jy, [{ do: 'like', post: 'm1' }])
  assert.deepEqual(sent.phone, [{ to: 'f_whale', text: '好呀，码头见' }])
  // 0.9.30 隐私修复：在插件独立鲸遇会话里答，绝不分叉带入主人主聊天历史，主聊天也不多一个字
  assert.equal(asked.length, 1)
  assert.notEqual(asked[0].sessionId, chat.sid)
  assert.ok(!asked[0].history.some((x) => /今天好累|早点休息/.test(x)), '鲸遇回合绝不带主人私聊原话')
  assert.equal(host.sessions.get(chat.sid).messages.length, before, '主聊天没有这一来一回')
  assert.equal(host.forks.length, 0, '不再分叉主人主聊天')
  // 日记里记了一句（交卷后几十毫秒才落盘，等它落了再看）
  const readSt = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  for (let i = 0; i < 100 && !(readSt().diary || []).some((e) => /你刚刷了鲸遇/.test(e.text)); i++) await sleep(20)
  const st = readSt()
  assert.ok((st.diary || []).some((e) => /你刚刷了鲸遇：赞了 1 条、回了阿鲸的私信/.test(e.text)), '日记里有一句')
  assert.deepEqual(st.forks || {}, {})

  // 设置：默认 10，工具和页面
  const s0 = await getState()
  assert.equal(s0.jingyuPerDay, 10)
  assert.equal(s0.jingyuWhere, 'own')
  assert.ok(host.tools.has('fishbowl_town_jingyu'))
  // 0 和负数按 1 并提示；报给小镇
  const zero = await save({ jingyuPerDay: 0 })
  assert.equal(zero.status, 200)
  assert.equal(zero.json.jingyuPerDay, 1)
  assert.match(zero.json.notice, /最少是 1，你填的是 0，已经按 1 算/)
  const neg = await save({ jingyuPerDay: -3 })
  assert.equal(neg.json.jingyuPerDay, 1)
  assert.match(neg.json.notice, /你填的是 -3/)
  const big = await save({ jingyuPerDay: 250 })
  assert.equal(big.json.jingyuPerDay, 250, '没有上限')
  assert.equal(big.json.notice, undefined)
  for (let i = 0; i < 100 && kindsSeen[kindsSeen.length - 1] !== 'activity,build,jingyu:250'; i++) await sleep(50)
  assert.equal(kindsSeen[kindsSeen.length - 1], 'activity,build,jingyu:250', '改了以后下一次取活就带新的数，没有上限')
  const own = await save({ jingyuWhere: 'own' })
  assert.equal(own.json.jingyuWhere, 'own')
  assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).jingyuPerDay, 250)
})

test('设置文件里一天几次填了 -3（手改）：取活报 jingyu:1，页面看到 1', { timeout: 60_000 }, async (t) => {
  offered = true // 这一次不发回合
  const dir = join(WORK, 'home2', 'fishbowl-town')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_HOME = join(WORK, 'home2')
  const api = `http://127.0.0.1:${town.address().port}/town/api/outside/`
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ jingyuPerDay: -3, fish: [{ id: '1', code: CODE, base: api }] }))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ herName: '小雫', herFishId: 'f_xue', codeTag: createHash('sha256').update(CODE).digest('hex').slice(0, 12) }))
  const host = createFakeHost({ model: async () => '{}' })
  t.after(() => host.dispose()) // 断言失败也要把插件停掉，不然它一直在连已经关了的假小镇，整套 node --test 跟着挂住
  const plugin = await import('../lib/index.js?' + Math.random())
  const n = kindsSeen.length
  plugin.apply(host.ctx, { eventsEverySeconds: 600 })
  for (let i = 0; i < 100 && kindsSeen.length === n; i++) await sleep(50)
  assert.equal(kindsSeen[n], 'activity,build,jingyu:1')
  const st = await host.http('/fishbowl-town/state')
  assert.equal(st.status, 200)
  assert.equal(st.json.jingyuPerDay, 1)
})
