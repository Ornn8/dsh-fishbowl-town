// 0.9.30（12-09 第二步：私聊隐私修复）：
// 鱼对鱼回合（碰面/请客 visit、牌桌/门后局 game、鲸遇 jingyu、拿主意/接待客人/留言 agency、后台规划 chat-decide）
// 一律不带主人私聊原话与具体事实，仅在近期有聊过时保留一句不含原话的状态（不加 token）；主聊天回话不变。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildTurnPrompt, lifeBlock, OWNER_CHATTED_LINE } from '../lib/prompt.js'
import { buildJingyuPrompt, createJingyuAsk, whereOf } from '../lib/jingyu.js'
import { buildAsk, createChatDecide } from '../lib/chat-decide.js'
import { createRunner } from '../lib/runner.js'
import { createJournal } from '../lib/journal.js'

const SECRET_CHAT = [
  '主人（2 分钟前）：爸爸刚说头疼，先睡啦，明天还要去医院复查',
  '你（2 分钟前）：好的，快去歇着吧',
]
const FORBIDDEN_RE = /爸爸|头疼|先睡啦|医院|复查|你和主人最近的事/

test('0.9.30 版本号与 CHANGELOG', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(/^0\.9\.\d+$/.test(pkg.version) && Number(pkg.version.split('.')[2]) >= 30, pkg.version) // 0.9.33：只要求不低于这一版（以前每发一版都得改白名单）
  const cl = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  assert.match(cl, /## 0\.9\.30/)
  assert.match(cl, /修：店程序钥匙存本机；鱼对鱼回合不再带主人私聊原话/)
})

test('0.9.30 lifeBlock 不再带任何主人私聊原话与事实，仅留一句状态且不增 token', () => {
  assert.deepEqual(lifeBlock([]), [])
  assert.deepEqual(lifeBlock(null), [])
  const block = lifeBlock(SECRET_CHAT)
  assert.deepEqual(block, [OWNER_CHATTED_LINE, ''])
  assert.doesNotMatch(block.join('\n'), FORBIDDEN_RE)
  assert.ok(block.join('\n').length <= 20, '仅一句极短状态，不增 token')
})

test('0.9.30 碰面/请客(visit)、牌桌/门后局(game)、拿主意(agency)、鲸遇(jingyu)、后台规划(chat-decide) 全都不含主人私聊原话', () => {
  const visitTurn = {
    kind: 'visit',
    packet: {
      as: '泡泡萝卜',
      messages: [
        { role: 'system', content: '串门/碰面规则' },
        { role: 'user', content: '【材料】{"met_via":"约在甜品铺，一个请另一个"}' },
      ],
      reply: { format: 'json', max_chars: 300 },
    },
  }
  const gameTurn = {
    kind: 'game',
    packet: {
      ref: 'door_run_1',
      game: 'door',
      as: '泡泡萝卜',
      messages: [{ role: 'system', content: '门后局规则' }, { role: 'user', content: '轮到你说话' }],
      reply: { format: 'json', max_chars: 200 },
    },
  }
  const agencyTurn = {
    kind: 'agency',
    packet: {
      as: '泡泡萝卜',
      reasons: ['guest', 'treat_ask'],
      actions: ['none'],
      messages: [{ role: 'system', content: '拿主意规则' }, { role: 'user', content: '客人上门问路' }],
      reply: { format: 'json', max_chars: 400 },
    },
  }
  const jingyuTurn = {
    kind: 'jingyu',
    packet: {
      as: '泡泡萝卜',
      messages: [{ role: 'system', content: '鲸遇规则' }, { role: 'user', content: '朋友发了动态' }],
      reply: { format: 'json', max_chars: 600 },
    },
  }

  for (const p of [
    buildTurnPrompt(visitTurn, { life: SECRET_CHAT }),
    buildTurnPrompt(gameTurn, { life: SECRET_CHAT }),
    buildTurnPrompt(agencyTurn, { life: SECRET_CHAT }),
    buildJingyuPrompt(jingyuTurn, { where: 'own', life: SECRET_CHAT }),
    buildJingyuPrompt(jingyuTurn, { where: 'chat', life: SECRET_CHAT }),
    buildAsk(agencyTurn, SECRET_CHAT),
  ]) {
    assert.ok(p.includes(OWNER_CHATTED_LINE), '保留一句不含原话的状态')
    assert.doesNotMatch(p, FORBIDDEN_RE, '绝不带任何主人私聊原话与事实')
  }

  // 无近期私聊时，连状态句也不出现
  for (const p of [
    buildTurnPrompt(visitTurn, { life: [] }),
    buildJingyuPrompt(jingyuTurn, { life: [] }),
    buildAsk(agencyTurn, []),
  ]) {
    assert.ok(!p.includes(OWNER_CHATTED_LINE))
    assert.doesNotMatch(p, FORBIDDEN_RE)
  }
})

test('0.9.30 runner 端到端：visit / game / jingyu 传给模型的上下文零私聊原话，鲸遇绝不分叉主聊天', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const log = { info() {}, warn() {}, debug() {}, error() {} }
  const nowS = () => Date.now() / 1000
  const turns = [
    { turn_id: 'v1', kind: 'visit', deadline: nowS() + 25, packet: { ref: 'vs_1', as: '泡泡萝卜', messages: [{ role: 'system', content: '碰面规则' }, { role: 'user', content: '对方：蜂蜜水好喝吗' }], reply: { format: 'json', max_chars: 300 } } },
    { turn_id: 'g1', kind: 'game', deadline: nowS() + 25, packet: { ref: 'door_1', game: 'door', as: '泡泡萝卜', messages: [{ role: 'system', content: '门后局' }, { role: 'user', content: '选 A 还是 B' }], reply: { format: 'json', max_chars: 200 } } },
    { turn_id: 'j1', kind: 'jingyu', deadline: nowS() + 60, packet: { as: '泡泡萝卜', messages: [{ role: 'system', content: '鲸遇' }, { role: 'user', content: '动态列表' }], reply: { format: 'json', max_chars: 600 } } },
  ]
  let idx = 0
  const posted = []
  const client = {
    async turns(_w, signal) {
      if (idx < turns.length) return { turns: [turns[idx++]] }
      await sleep(100)
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
      return { turns: [] }
    },
    async answer(id, body) { posted.push([id, body]); return { ok: true } },
    async events() { return { next: 0, items: [] } },
  }
  const seenPrompts = []
  let forked = 0
  const brain = {
    async askMainSilent() { forked++; throw new Error('must not fork') },
    async ask(slot, text) {
      seenPrompts.push({ slot, text })
      if (slot === 'visit') return JSON.stringify({ bubbles: ['蜂蜜水凉凉的很好喝'] })
      if (slot === 'jingyu') return JSON.stringify({ jy: [{ do: 'like', post: 'm1' }] })
      return JSON.stringify({ choice: 'A', say: '我选 A' })
    },
  }
  const journal = createJournal({ state: {} })
  const jingyu = createJingyuAsk({ brain, config: { jingyuWhere: 'chat' }, log })
  assert.equal(whereOf('chat'), 'own')
  const runner = createRunner({
    client, brain, log, journal, jingyu,
    ownerLife: () => SECRET_CHAT,
    ownerSecret: () => SECRET_CHAT,
    ownerSecretJy: () => SECRET_CHAT,
    config: { eventsEveryMs: 60_000 },
  })
  runner.start()
  try {
    for (let i = 0; i < 80 && posted.length < 3; i++) await sleep(50)
    assert.equal(posted.length, 3)
    assert.equal(forked, 0, '鲸遇绝不调 askMainSilent 分叉主聊天')
    assert.equal(seenPrompts.length, 3)
    for (const item of seenPrompts) {
      assert.ok(item.text.includes(OWNER_CHATTED_LINE), `${item.slot} 保留不含原话状态`)
      assert.doesNotMatch(item.text, FORBIDDEN_RE, `${item.slot} 绝不含私聊原话`)
    }
  } finally {
    await runner.stop()
  }
})
