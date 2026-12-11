// 0.9.27（12-06 P0-4）：去掉「别在主聊天提鲸遇」禁令；把今天上报 / 新合照 / 牌局名次等真事放进现有 town-context 近况槽；不新增主动推送 / agent.followup / 回合。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JY_INTRO, buildJingyuPrompt } from '../lib/jingyu.js'
import { createChatTools } from '../lib/chat-tools.js'
import { createDiary, diaryEntry } from '../lib/diary.js'
import { renderBlock, renderFresh, createTownContext } from '../lib/town-context.js'

test('0.9.27 版本号只在 package.json 单一来源定义', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(/^0\.9\.\d+$/.test(pkg.version) && Number(pkg.version.split('.')[2]) >= 27, pkg.version) // 0.9.33：只要求不低于这一版（以前每发一版都得改白名单）
})

test('0.9.27 鲸遇提示词与工具说明已去掉禁止在主聊天提鲸遇的文案', () => {
  assert.doesNotMatch(JY_INTRO, /主人在聊天里自己说起鲸遇，你照常说/)
  assert.doesNotMatch(JY_INTRO, /这一来一回只在你和小镇之间，不会出现在你和主人的聊天里/)
  assert.match(JY_INTRO, /顺嘴提一句/)

  const prompt = buildJingyuPrompt({ kind: 'jingyu', packet: { as: '小鱼', messages: [{ role: 'user', content: '动态' }] } }, { where: 'own' })
  assert.ok(prompt.includes(JY_INTRO))

  const tools = createChatTools({ live: () => null, journal: { recent: () => [], rules: () => '', holds: () => [] }, diary: { today: () => [] }, log: {} })
  const jy = tools.find((t) => t.name === 'fishbowl_town_jingyu')
  assert.ok(jy)
  assert.doesNotMatch(jy.description, /主人没提鲸遇时不用调用/)
})

test('0.9.27 今天上报 / 新合照 / 牌局名次进入 diary 与 town-context 近况槽，且无主动推送', async () => {
  const nowMs = Date.parse('2026-12-06T08:00:00Z')
  const state = {}
  const diary = createDiary({ state, now: () => nowMs })

  const ePaper = diary.record({ id: 1, kind: 'paper', ts: nowMs / 1000, data: { facts: '《肥鱼日报》报道了贝壳码头的新茶摊' } })
  assert.equal(ePaper.tag, 'paper')
  assert.match(ePaper.text, /今天上了日报/)

  const ePhoto = diary.record({ id: 2, kind: 'media', ts: nowMs / 1000 + 10, data: { what: 'photo_done', facts: '你和小栗的合照洗出来了（1张），放进了相册。你付了58鲸币。' } })
  assert.equal(ePhoto.tag, 'media')
  assert.equal(ePhoto.highlight, true)
  assert.match(ePhoto.text, /小栗/)
  assert.doesNotMatch(ePhoto.text, /58鲸币|¥/)

  const eGame = diary.record({ id: 3, kind: 'digest', ts: nowMs / 1000 + 20, data: { game_name: '默契电波', players: ['阿鲸', '小栗'], result: '赢了', rank: 1 } })
  assert.equal(eGame.tag, 'game')
  assert.match(eGame.text, /第 1 名/)

  // renderFresh（现有近况槽）包含今天上报、新合照、牌局名次
  const recent = diary.today().map((e) => ({ ts: e.ts, tag: e.tag, line: e.text }))
  const fresh = renderFresh(recent, nowMs - 60_000)
  assert.match(fresh, /今天上了日报/)
  assert.match(fresh, /合照洗出来了/)
  assert.match(fresh, /第 1 名/)
  assert.match(fresh, /顺嘴提一句/)

  // renderBlock（主人隔一阵回来）也包含这些真事与顺嘴提引导，仍保留底线行
  const news = diary.digest({ voice: 'her', maxChars: 520, maxLines: 4 })
  const block = renderBlock({}, { nowMs, news })
  assert.match(block, /今天上了日报|合照洗出来了|第 1 名/)
  assert.match(block, /顺嘴提一句/)
  assert.match(block, /不催(?:他|主人)来小镇/)

  // 确认 town-context 只在 agent/pre-step 主人主动开口那一轮注入，不触发任何 agent.followup
  let hook = null
  const followups = []
  const tc = createTownContext({
    fetchBonds: async () => ({}),
    extras: () => ({ news, recent }),
    isOwnerChat: (sid) => sid === 'owner-1',
    now: () => nowMs + 15 * 60_000,
  })
  tc.attach({
    on: (name, fn) => { hook = { name, fn } },
    agent: { followup: (...args) => followups.push(args) },
  })
  assert.equal(hook.name, 'agent/pre-step')
  const res = await hook.fn(
    { agent: { session: { id: 'owner-1' } }, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: '早上好' }], source: { kind: 'user' } }] }),
  )
  assert.equal(followups.length, 0)
  const injected = res.messages.find((m) => m.source?.kind === 'fishbowl-town-context')
  assert.ok(injected)
  assert.match(injected.content[0].text, /今天上了日报/)
  assert.match(injected.content[0].text, /合照洗出来了/)
  assert.match(injected.content[0].text, /第 1 名/)
})

test('0.9.27 diaryEntry 不对无内容的 paper 建空条目', () => {
  assert.equal(diaryEntry({ kind: 'paper', data: {} }), null)
})
