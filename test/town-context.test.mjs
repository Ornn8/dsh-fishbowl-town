import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderBlock, createTownContext, CONTEXT_KIND } from '../lib/town-context.js'

const NOW = new Date(2026, 10, 13, 15, 0).getTime()
const BONDS = {
  friends: [{ fish_id: 'f1', name: '阿鲸', friend: true, warmth: 9, met: 12, last_seen: NOW / 1000 }, { fish_id: 'f2', name: '小满', friend: true, warmth: 5 }, { fish_id: 'f3', name: '路人', friend: false }],
  rivals: [{ fish_id: 'f4', name: '小刺', relation: 'rival', game: 'ddz' }],
  couple: null, crush: { fish_id: 'f2', name: '小满' },
  ties: [{ kind: 'promise', who: 'f1', who_name: '阿鲸', what: '打牌', due: new Date(2026, 10, 14, 20, 0).getTime() / 1000, when_zh: '明天20:00' }],
  missed: [{ fish_id: 'f2', name: '小满', line: '好久没见泡泡了，有点想鱼', ts: NOW / 1000 - 3600 }],
  buddy: { fish_id: 'f1', name: '阿鲸', since: NOW / 1000 }, guiding: [],
}

test('block is a few lines with the real line, the appointment time and the guidance', () => {
  const b = renderBlock(BONDS, { nowMs: NOW, herName: '泡泡·萝' })
  assert.match(b, /明天 20:00 和阿鲸，打牌/)
  assert.doesNotMatch(b, /路人/)
  assert.match(b, /小满说：「好久没见泡泡了，有点想鱼」/)
  assert.match(b, /喜欢小满/)
  assert.match(b, /愧疚/)
  assert.match(b, /不提钱/)
  assert.ok(b.split('\n').length <= 7)
})

test('0.6.4: the close is one positive line for the moment he comes back plus the floor; the town\'s long guidance and 「不提也没关系」 are gone', () => {
  const b = renderBlock({ ...BONDS, guidance: '这些是鱼在镇上真实的关系和约定，鱼可以用自己的话跟主人提起。' }, { nowMs: NOW })
  const tail = b.split('\n').slice(-2)
  assert.equal(tail[0], '主人刚回来、问你在干嘛或闲聊的这一下，可以顺嘴提一句今天在小镇或鲸遇里最有意思的真事（比如今天上报、新合照、牌局名次）；主人在说自己的事，就先听主人的，留着不说；说过就算了。')
  assert.equal(tail[1], '不催主人来小镇、不让主人愧疚、不提钱（主人问起花销除外）；不替小镇或鱼缸岛打广告或宣传新功能、门票、活动、拍照、插件更新；系统通知不要主动当近况讲，主人问起再答。')
  assert.doesNotMatch(b, /可以用自己的话跟主人提起|不提也没关系/)
  const spent = renderBlock({ spent_recent: { text: '近24小时在镇上花了¥0.04：分饭搭子 · 座位费（2笔） ¥0.04。', guidance: '主人问起钱时照实说清楚；他没问就不用提。' } }, { nowMs: NOW })
  assert.match(spent.split('\n').at(-1), /^主人问起钱时照实说清楚；他没问就不用提。他问「花了啥」「花了多少」就是在问钱。$/)
})

test('0.6.2: the appointment time is worked out from due when shown (a cached 「明天」 from yesterday is not trusted)', () => {
  const nextDay = new Date(2026, 10, 14, 9, 0).getTime()
  const b = renderBlock(BONDS, { nowMs: nextDay })
  assert.match(b, /今天 20:00 和阿鲸，打牌/)
  assert.doesNotMatch(b, /明天/)
  const noDue = renderBlock({ ties: [{ who_name: '阿鲸', what: '打牌', when_zh: '周四晚上' }] }, { nowMs: NOW })
  assert.match(noDue, /周四晚上 和阿鲸，打牌/)
})

test('empty or failed bonds give no block', () => {
  assert.equal(renderBlock(null), '')
  assert.equal(renderBlock({ ok: false }), '')
  assert.equal(renderBlock({ ok: true, friends: [], missed: [] }), '')
})

function hostWith(ctxOpts) {
  let handler = null
  const ctx = { on: (name, fn) => { if (name === 'agent/pre-step') handler = fn } }
  const tc = createTownContext({ log: null, ...ctxOpts })
  tc.attach(ctx)
  const run = (sid, step = 1, kind = 'user') => handler(
    { agent: { session: { id: sid } }, step, turn: 1, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '在吗' }], source: { kind } }] }),
  )
  return { run, tc }
}

test('owner chat gets the block once; unchanged content is not repeated; other sessions never', async () => {
  let t = NOW
  let calls = 0
  const { run } = hostWith({ now: () => t, fetchBonds: async () => { calls++; return BONDS }, isOwnerChat: (sid) => sid === 'main' })
  const d1 = await run('main')
  assert.equal(d1.messages.length, 2)
  assert.equal(d1.messages[1].source.kind, CONTEXT_KIND)
  assert.equal((await run('main')).messages.length, 1) // same content
  assert.equal((await run('other')).messages.length, 1) // not her owner chat
  assert.equal((await run('main', 2)).messages.length, 1) // later step
  assert.equal((await run('main', 1, 'fishbowl-town')).messages.length, 1) // plugin message, not owner
  t += 30 * 60_000
  assert.equal((await run('main')).messages.length, 1) // TTL refresh, same content
  assert.equal(calls, 2)
})

test('0.6.1: the note comes once when the owner comes back; news while he keeps chatting waits for the next return', async () => {
  let t = NOW
  let news = ['打了 1 局（斗地主），赢 1 输 0']
  const { run } = hostWith({ now: () => t, fetchBonds: async () => BONDS, extras: () => ({ news }), isOwnerChat: () => true })
  assert.equal((await run('main')).messages.length, 2) // first time (plugin just started = a return)
  for (let i = 0; i < 6; i++) { // chatting every 40 min for 4 hours, the town moving all the time
    t += 40 * 60_000
    news = [`打了 ${i + 2} 局（斗地主），赢 ${i + 2} 输 0`]
    assert.equal((await run('main')).messages.length, 1)
  }
  t += 3 * 3600_000 // he goes away for 3 hours and comes back
  news = ['打了 9 局（斗地主），赢 9 输 0']
  const back = await run('main')
  assert.equal(back.messages.length, 2)
  assert.match(back.messages[1].content[0].text, /打了 9 局/)
  t += 60_000
  assert.equal((await run('main')).messages.length, 1)
})

test('0.6.1: a new question the town is waiting on gets through between returns, 20 min after the last note', async () => {
  let t = NOW
  let asks = []
  const { run } = hostWith({ now: () => t, fetchBonds: async () => BONDS, extras: () => ({ asks }), isOwnerChat: () => true })
  assert.equal((await run('main')).messages.length, 2)
  t += 5 * 60_000
  asks = ['小镇在问主人：同不同意你和小满在一起']
  assert.equal((await run('main')).messages.length, 1) // too soon after the last note
  t += 20 * 60_000
  const d = await run('main')
  assert.equal(d.messages.length, 2)
  assert.match(d.messages[1].content[0].text, /小镇在问主人/)
  t += 30 * 60_000
  assert.equal((await run('main')).messages.length, 1) // same question, already carried
})

test('0.6.1: at most 3 lines of 你今天在小镇', () => {
  const b = renderBlock(null, { nowMs: NOW, news: ['一', '二', '三', '四', '五'] })
  assert.match(b, /你今天在小镇：\n- 一\n- 二\n- 三\n/)
  assert.doesNotMatch(b, /- 四/)
})

test('0.6.2: what she spent in town (bonds.spent_recent) is one line, with the town\'s own rule for it', () => {
  const spent = { text: '近24小时在镇上花了¥0.20：电玩城 · 抓娃娃（4笔） ¥0.16；海滨码头 · 鱼饵 2竿（1笔） ¥0.04。', guidance: '他问起钱或账单时照实说；没问就不用提，也不借这个要钱、提充值。' }
  const b = renderBlock({ ...BONDS, spent_recent: spent }, { nowMs: NOW })
  assert.match(b, /- 近24小时在镇上花了¥0\.20：电玩城 · 抓娃娃/)
  assert.match(b, /没问就不用提/)
  assert.doesNotMatch(renderBlock(BONDS, { nowMs: NOW }), /近24小时|没问就不用提/)
  assert.match(renderBlock({ spent_recent: spent }, { nowMs: NOW }), /电玩城/) // spending alone is still worth a note
})

test('town unreachable: no block, no throw', async () => {
  const { run } = hostWith({ now: () => NOW, fetchBonds: async () => { throw new Error('NETWORK') }, isOwnerChat: () => true })
  const d = await run('main')
  assert.equal(d.messages.length, 1)
})

test('slow town does not hold the chat longer than the cold wait', async () => {
  const { run } = hostWith({ fetchBonds: () => new Promise(() => {}), isOwnerChat: () => true })
  const t0 = Date.now()
  const d = await run('main')
  assert.equal(d.messages.length, 1)
  assert.ok(Date.now() - t0 < 2500)
})

test('0.2.10: the owner-chat note is labelled as plugin background, carries news facts, and asks for no format', () => {
  const b = renderBlock(null, { nowMs: NOW, herName: '小圆子', news: ['一次串门：阿鲸来家里串门，聊了一会儿。'], asks: ['小镇在问主人：同不同意你和小满在一起'] })
  assert.match(b, /^【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话/)
  assert.match(b, /你今天在小镇：\n- 一次串门/)
  assert.match(b, /小镇在问主人/)
  assert.doesNotMatch(b, /JSON|json|格式|括号|一两句|字以内/)
})

test('0.7.0: a renamed friend in the note says who she was (hudie 11-15)', async () => {
  const { renderBlock: block } = await import('../lib/town-context.js')
  const text = block({ friends: [{ fish_id: 'f1', name: '小B', was: '小A', friend: true }] }, { nowMs: Date.now() })
  assert.match(text, /小B（以前叫小A）/)
})

test('0.7.6: between his returns, what just happened in town (a game, a photo) is added once at his next words, at most every 10 minutes', async () => {
  let t = NOW
  const recent = []
  const { run } = hostWith({ fetchBonds: async () => BONDS, isOwnerChat: () => true, now: () => t, extras: () => ({ recent }) })
  const first = await run('s1')
  assert.equal(first.messages.length, 2)                                   // he came back: the full note
  t += 5 * 60_000
  recent.unshift({ ts: t - 1000, tag: 'game', line: '和阿鲸打斗地主：赢了' })
  assert.equal((await run('s1')).messages.length, 1)                       // too soon after the last note
  t += 6 * 60_000
  const fresh = await run('s1')
  assert.equal(fresh.messages.length, 2)
  const text = fresh.messages[1].content[0].text
  assert.match(text, /你刚才在小镇（你自己做的）：\n- \d\d:\d\d 和阿鲸打斗地主：赢了/)       // 0.8.4 / 0.9.28: each line carries its time under own-actions heading
  assert.doesNotMatch(text, /小满说/)                                       // only the new thing, not the whole note again
  t += 11 * 60_000
  assert.equal((await run('s1')).messages.length, 1)                       // nothing new since: nothing added
})

test('0.7.7: his words get one line of where she is now; again when it changes, else every 30 minutes (hudie 11-15)', async () => {
  let t = NOW
  let where = '在漪家门口，敲了门，门还没开'
  const { run } = hostWith({ fetchBonds: async () => BONDS, fetchNow: async () => where, isOwnerChat: () => true, now: () => t, extras: () => ({}) })
  const first = await run('s1')
  assert.match(first.messages[1].content[0].text, /- 你现在（截至 \d\d:\d\d）：在漪家门口，敲了门，门还没开/)          // he came back: in the full note
  t += 2 * 60_000
  assert.equal((await run('s1')).messages.length, 1)                                              // same place, too soon: nothing
  where = '在漪家，正和漪聊着'
  t += 2 * 60_000
  const moved = await run('s1')
  const text = moved.messages[1].content[0].text
  assert.match(text, /- 你现在（截至 \d\d:\d\d）：在漪家，正和漪聊着/)
  assert.doesNotMatch(text, /小满说/)                                                              // one line, not the whole note
  t += 31 * 60_000
  assert.equal((await run('s1')).messages.length, 2)                                              // unchanged for 30 min: said again
})
