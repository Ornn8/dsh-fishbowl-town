// 0.9.28（12-06）：系统通知与「你自己做的」分层；公告类 tell 绝不进简报与主聊天近况；零额外回合。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SYS_NOTICE_TAG, cleanNotice, isBoardNotice, isQuiet, isSystemTell, noMoney, tellKindOf } from '../lib/events.js'
import { createDiary, diaryEntry } from '../lib/diary.js'
import { briefNoticeOf, briefOf, briefText, nightText } from '../lib/brief.js'
import { createTownContext, renderBlock, renderFresh } from '../lib/town-context.js'

test('0.9.28+ 版本号只在 package.json 单一来源定义且已升至 0.9.30', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(/^0\.9\.\d+$/.test(pkg.version) && Number(pkg.version.split('.')[2]) >= 30, pkg.version) // 0.9.33：只要求不低于这一版（以前每发一版都得改白名单）
})

test('0.9.28 公告类 tell（notice/board/town_notice/world_board）绝不进 diary、brief 与 town-context', () => {
  const castle = {
    id: 901,
    kind: 'service',
    ts: 1_800_000_000,
    data: {
      what: 'world',
      tell_kind: 'notice',
      scope: 'board',
      facts: '西峰城堡门后两层现在开放参观了，通票 50 鲸币，去试试吧！',
    },
  }
  const board = { id: 902, kind: 'service', ts: 1_800_000_010, data: { what: 'world_board', facts: '新功能上线，直接改价' } }
  const townNotice = { id: 903, kind: 'town_notice', ts: 1_800_000_020, data: { what: 'plugin_update', tell_kind: 'notice', facts: '插件有新版本' } }

  for (const item of [castle, board, townNotice]) {
    assert.equal(isBoardNotice(item), true)
    assert.equal(isQuiet(item), true)
    assert.equal(isSystemTell(item), false)
    assert.equal(diaryEntry(item), null)
  }
})

test('0.9.28 个人资产/财务/处罚/社交系统通知进 sys_notice，不进 digest 也不触发主动 briefOf', () => {
  const nowMs = Date.parse('2026-12-06T09:00:00Z')
  const state = {}
  const diary = createDiary({ state, now: () => nowMs })

  const asset = {
    id: 1001,
    kind: 'service',
    ts: nowMs / 1000,
    data: {
      what: 'world',
      tell_kind: 'asset',
      scope: 'personal',
      facts: '地号 L-1164 此前停业，现已恢复营业。要不要在城堡门口留个影？{"do":"photo"}',
    },
  }
  const money = {
    id: 1002,
    kind: 'service',
    ts: nowMs / 1000 + 10,
    data: {
      what: 'world',
      tell_kind: 'money',
      scope: 'personal',
      facts: '之前程序漏洞让你的店多扣了 106 鲸币水电，已经全额退回你手里了。',
    },
  }

  assert.equal(tellKindOf(asset), 'asset')
  assert.equal(isSystemTell(asset), true)
  assert.equal(isBoardNotice(asset), false)

  const eAsset = diary.record(asset)
  const eMoney = diary.record(money)
  assert.equal(eAsset.tag, SYS_NOTICE_TAG)
  assert.equal(eAsset.tellKind, 'asset')
  assert.match(eAsset.text, /L-1164/)
  assert.doesNotMatch(eAsset.text, /留个影|\{"do"/)

  // 财务退款通知保留金额事实（供主人问起时如实答），不会因为 noMoney 被删空
  assert.equal(eMoney.tag, SYS_NOTICE_TAG)
  assert.equal(eMoney.tellKind, 'money')
  assert.match(eMoney.text, /106 鲸币/)

  // 系统通知绝不混进「今天在小镇」digest，也绝不触发主动 briefOf
  assert.deepEqual(diary.digest({ voice: 'her' }), [])
  assert.equal(briefOf(eAsset), '')
  assert.equal(briefOf(eMoney), '')
  assert.match(briefNoticeOf(eAsset), /L-1164/)
})

test('0.9.28 noMoney 去掉鲸币、拍照推销与 JSON 动作语法；cleanNotice 保留退款但去掉推销', () => {
  assert.equal(noMoney('买了可颂。花了 15 鲸币。要不要在门口留个影？{"do":"photo"}'), '买了可颂。')
  assert.equal(noMoney('你的艺术照洗出来了，真好看。艺术照 15 鲸币一张。'), '你的艺术照洗出来了，真好看。')
  assert.equal(cleanNotice('退回 106 鲸币。要不要在城堡留个影？"media":"photo"'), '退回 106 鲸币。')
})

test('0.9.28 renderFresh / briefText / nightText 拆清「你自己做的」与「镇上通知（系统发的，可不提）」且零主动推送', async () => {
  const nowMs = Date.parse('2026-12-06T10:00:00Z')
  const recent = [
    { ts: nowMs - 120_000, tag: 'did', line: '在海风吧台调了一杯热可可' },
    { ts: nowMs - 60_000, tag: SYS_NOTICE_TAG, tellKind: 'asset', line: '地号 L-1164 此前停业，现已恢复营业。' },
  ]
  const fresh = renderFresh(recent, nowMs - 300_000)
  assert.match(fresh, /你刚才在小镇（你自己做的）：\n- \d\d:\d\d 在海风吧台调了一杯热可可/)
  assert.match(fresh, /镇上通知（系统发的，可不提）：\n- \d\d:\d\d 地号 L-1164 此前停业，现已恢复营业。/)
  assert.match(fresh, /不要主动当近况讲给主人/)
  assert.match(fresh, /不替小镇或鱼缸岛打广告/)

  const bText = briefText(['买了两个可颂'], ['地号 L-1164 恢复营业'])
  assert.match(bText, /你刚才在小镇（你自己做的）：买了两个可颂/)
  assert.match(bText, /镇上通知（系统发的，可不提）：地号 L-1164 恢复营业/)
  assert.match(bText, /不要主动当近况讲给主人/)

  const nText = nightText(['和阿鲸聊得挺开心'], ['地号 L-1164 恢复营业'])
  assert.match(nText, /你今天在小镇（你自己做的）：和阿鲸聊得挺开心/)
  assert.match(nText, /镇上通知（系统发的，可不提）：地号 L-1164 恢复营业/)

  const block = renderBlock({}, { nowMs, news: ['今天上了日报'] })
  assert.match(block, /不替小镇或鱼缸岛打广告/)
  assert.match(block, /系统通知不要主动当近况讲/)

  // town-context 仅在主人开口时被动附着，且系统通知到达后不触发 agent.followup
  let hook = null
  const followups = []
  let t = nowMs
  const list = []
  const tc = createTownContext({
    fetchBonds: async () => ({}),
    extras: () => ({ news: ['今天打了 1 局牌'], recent: list }),
    isOwnerChat: (sid) => sid === 'owner-1',
    now: () => t,
  })
  tc.attach({
    on: (name, fn) => { hook = { name, fn } },
    agent: { followup: (...args) => followups.push(args) },
  })
  // 第一轮：先放概况
  await hook.fn(
    { agent: { session: { id: 'owner-1' } }, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: '嗨' }], source: { kind: 'user' } }] }),
  )
  // 2 分钟后收到一条资产类系统通知（主人再开口时被动进入「镇上通知」区，且不会等 10 分钟，也不触发主动推送）
  t += 2 * 60_000
  list.unshift({ ts: t - 1000, tag: SYS_NOTICE_TAG, tellKind: 'asset', line: '地号 L-1164 恢复营业。' })
  const res2 = await hook.fn(
    { agent: { session: { id: 'owner-1' } }, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: '最近镇上有通知吗' }], source: { kind: 'user' } }] }),
  )
  assert.equal(followups.length, 0)
  const injected = res2.messages.find((m) => m.source?.kind === 'fishbowl-town-context')
  assert.ok(injected)
  assert.match(injected.content[0].text, /镇上通知（系统发的，可不提）：/)
  assert.match(injected.content[0].text, /L-1164/)
  assert.doesNotMatch(injected.content[0].text, /你刚才在小镇（你自己做的）：/)
  // 再开口没有新通知，不重复注入
  t += 60_000
  const res3 = await hook.fn(
    { agent: { session: { id: 'owner-1' } }, step: 1 },
    async () => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text: '知道了' }], source: { kind: 'user' } }] }),
  )
  assert.equal(res3.messages.length, 1)
})
