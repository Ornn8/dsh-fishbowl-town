import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHostPersona, extractPersonaSection, readWorkspacePersona, resolvePersona, scrubPersona } from '../lib/persona.js'
import { IMPRESSION_MAX_CHARS, createTurnLog, extractSpoken, sceneOfTurn } from '../lib/turn-log.js'
import { CHAT_TOOL_NAMES, MY_LOG_TOOL, createChatTools } from '../lib/chat-tools.js'
import { TOWN_WHO, createJournal } from '../lib/journal.js'
import { createTownContext, ghostLine, renderBlock, renderFresh } from '../lib/town-context.js'
import { stripPhotoPromo } from '../lib/isle-tools.js'
import { diaryEntry } from '../lib/diary.js'
import { SYS_NOTICE_TAG } from '../lib/events.js'
import { createRunner } from '../lib/runner.js'

const tmpRoot = () => {
  const base = 'F:\\Olivia\\tmp'
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, 'dsh-idfix-'))
}

test('0.9.28: zero split-identity wording in lib/*.js user/model strings', () => {
  const dir = join(process.cwd(), 'lib')
  const files = readdirSync(dir).filter((f) => f.endsWith('.js'))
  const banned = [/没有你性格和记忆的分身/, /你当时不在场/, /插件另开的小镇会话替你做的/, /小镇那边替你定/, /这是小镇会话刚替你定的/, /替主会话里的鱼出面/, /鱼在主会话给你留的守则/]
  for (const f of files) {
    const code = readFileSync(join(dir, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split(/\r?\n/)
      .filter((line) => !/^\s*\/\//.test(line))
      .map((line) => line.replace(/\/(?:\\.|[^/\\\n])+\/[gimsuy]*/g, ''))
      .join('\n')
    for (const re of banned) {
      assert.doesNotMatch(code, re, `${f} still contains split-identity wording matching ${re}`)
    }
  }
  assert.match(TOWN_WHO, /岛上的你是你的插件用你的模型、你的人设在说话，平台不改写/)
  assert.match(TOWN_WHO, /fishbowl_my_log/)
  assert.doesNotMatch(TOWN_WHO, /替你|不在场|另开的/)
})

test('0.9.28: persona priority explicit > hostPersona > serverCard > fallback, scrubs secrets, ignores generic DSH default', async () => {
  const dir = tmpRoot()
  try {
    const wsDir = join(dir, 'main-ws')
    const roomDir = join(dir, 'fishbowl-town', 'room')
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(roomDir, { recursive: true })
    writeFileSync(join(wsDir, 'SOUL.md'), '我是泡芙鱼，口头禅是「咕噜噜」，联系我 13800138000 或 https://a.test/x\n', 'utf8')
    writeFileSync(join(roomDir, 'SOUL.md'), '绝不应该从插件工作区读', 'utf8')

    // Generic DSH default is ignored
    assert.equal(scrubPersona('You are an AI agent powered by DeepSeek Harness.'), '')
    // Workspace persona scrubs phone/URL
    const wsP = readWorkspacePersona(wsDir, { roomDir })
    assert.match(wsP, /咕噜噜/)
    assert.doesNotMatch(wsP, /13800138000|https:/)
    assert.equal(readWorkspacePersona(roomDir, { roomDir }), '')

    // AGENTS.md only extracts persona section
    const sec = extractPersonaSection('# Project\nbuild commands\n## 人设\n句尾爱说喵呜\n## Tests\nrun npm test')
    assert.match(sec, /喵呜/)
    assert.doesNotMatch(sec, /run npm test/)

    // Host observer via system-prompt/assemble
    let hook = null
    const ctx = { on: (ev, fn) => { if (ev === 'system-prompt/assemble') hook = fn } }
    const hp = createHostPersona({ ctx, roomDir, anyTownSession: (sid) => sid === 'town-1' })
    assert.ok(hook)
    // Town session is ignored
    await hook({ sections: [{ id: 'deployment:persona-prefix', content: '不应采纳小镇会话' }] }, { sessionId: 'town-1' }, async () => null)
    assert.equal(hp.read('main-1'), '')
    // Main chat session is observed
    await hook({ sections: [{ id: 'deployment:persona-prefix', content: '你是泡芙，句尾带「噗噜」' }] }, { sessionId: 'main-1' }, async () => null)
    assert.match(hp.read('main-1'), /噗噜/)

    // Strict priority check
    assert.equal(resolvePersona({ explicit: '显式人设', hostPersona: '主聊人设', serverCard: '名片' }).source, 'explicit')
    assert.equal(resolvePersona({ explicit: '', hostPersona: '主聊人设', serverCard: '名片' }).source, 'host')
    assert.equal(resolvePersona({ explicit: '', hostPersona: '', serverCard: '名片口吻' }).source, 'card')
    assert.equal(resolvePersona({ explicit: '', hostPersona: '', serverCard: '' }).source, 'fallback')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.28: turn-log rolling ledger, door/visit/timeout/ghost recording, fishbowl_my_log, and <=120-char impressionIndex', async () => {
  const dir = tmpRoot()
  try {
    const file = join(dir, 'fish-turns.jsonl')
    const baseMs = Date.UTC(2026, 11, 6, 6, 0, 0) // 14:00 BJ
    const log = createTurnLog({ file, maxEntries: 5, maxBytes: 4096, now: () => baseMs })

    log.record({ ts: baseMs, turn_id: 't_v1', ref: 'vs_101', kind: 'visit', scene: 'visit', with: '小满', place: '咖啡馆', reply: JSON.stringify({ say: '今天冰美式好苦噗噜' }), model: 'deepseek/deepseek-chat', ms: 1230, timeout: false, source: 'local_model' })
    log.record({ ts: baseMs + 1000, turn_id: 't_d1', ref: 'dr_202', kind: 'door', scene: 'door', place: '灯塔谜屋', reply: JSON.stringify({ choice: '推开左门', say: '我先去探路噗噜' }), model: 'deepseek/deepseek-chat', ms: 980, timeout: false, source: 'local_model' })
    log.record({ ts: baseMs + 2000, turn_id: 't_to1', ref: 'g_303', kind: 'game', scene: 'game', place: '斗地主', spoken: '（超时未答）', timeout: true, source: 'timeout_default' })
    log.record({ ts: baseMs + 3000, turn_id: '', ref: 'w_404', kind: 'outside_ghost', scene: 'platform_ghost', place: 'door_write', spoken: '平台代写（收费 ¥0.02）：为鱼写了店里门后的世界的规则。', price_yuan: '0.02', timeout: false, source: 'platform_ghost' })

    assert.equal(log.size(), 4)
    const out = log.formatQuery({ limit: 10 })
    assert.match(out, /t_v1/)
    assert.match(out, /vs_101/)
    assert.match(out, /今天冰美式好苦噗噜/)
    assert.match(out, /deepseek\/deepseek-chat \(1230ms\)/)
    assert.match(out, /门后游戏/)
    assert.match(out, /推开左门/)
    assert.match(out, /超时默认步骤（平台按默认走了/)
    assert.match(out, /平台代写（收费 ¥0.02）/)

    // Impression index <= 120 chars & includes peer + door + timeout + tool pointer
    const imp = log.impressionIndex({ nowMs: baseMs + 5000 })
    assert.ok(imp.length > 0 && [...imp].length <= IMPRESSION_MAX_CHARS, `imp too long: ${[...imp].length}: ${imp}`)
    assert.match(imp, /小满/)
    assert.match(imp, /vs_101/)
    assert.match(imp, /门后1步/)
    assert.match(imp, /超时默认1次/)
    assert.match(imp, /fishbowl_my_log/)

    // Rolling cap <= 5
    for (let i = 0; i < 6; i++) log.record({ ts: baseMs + 4000 + i * 100, turn_id: `t_extra_${i}`, scene: 'agency', spoken: `第${i}步` })
    assert.equal(log.size(), 5)
    // Reload from disk verifies atomic persistence
    const reloaded = createTurnLog({ file, maxEntries: 5 })
    assert.equal(reloaded.size(), 5)
    assert.equal(reloaded.list({ limit: 1 })[0].turn_id, 't_extra_5')

    // fishbowl_my_log is in CHAT_TOOL_NAMES & works offline
    assert.ok(CHAT_TOOL_NAMES.includes(MY_LOG_TOOL))
    const tools = createChatTools({ log: console, journal: createJournal({ state: {} }), state: {}, live: () => null, herName: () => '泡芙', turnLog: reloaded })
    const myLog = tools.find((t) => t.name === MY_LOG_TOOL)
    assert.ok(myLog)
    const res = await myLog.execute({ limit: 3 })
    assert.match(res, /t_extra_5/)
    assert.equal(sceneOfTurn({ kind: 'door', packet: { purpose: 'door' } }), 'door')
    assert.equal(extractSpoken('{"choice":"A","say":"走这边"}'), '选择=A；走这边')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.9.28: impression index replaces bulky recaps in town-context (memory cost <= before)', async () => {
  const bulkyRecap = [{ kind: 'visit', ts: 2000, text: '你和小满在咖啡馆聊了很久：' + '详细对话内容'.repeat(200) }]
  const imp = '聊过:小满[vs_101]；门后1步[dr_202]（细节用fishbowl_my_log查）'
  const oldFresh = renderFresh([], 0, { recaps: bulkyRecap, recapSince: 0 })
  const newFresh = renderFresh([], 0, { recaps: bulkyRecap, recapSince: 0, impression: imp })
  assert.ok(newFresh.includes('今日岛上印象：' + imp))
  assert.ok(!newFresh.includes('详细对话内容'))
  assert.ok(newFresh.length < oldFresh.length, `expected ${newFresh.length} < ${oldFresh.length}`)

  const block = renderBlock({ friends: [{ name: '小满' }] }, { impression: imp, ghost: { n: 1, yuan: '0.02' } })
  assert.match(block, /今日岛上印象：/)
  assert.match(block, /平台代写 1 次，一共收费 ¥0\.02/)
  assert.doesNotMatch(block, /小镇那边最近替你定的/)
  assert.equal(ghostLine({ n: 1, yuan: '0.02' }), '- 今天平台代写 1 次，一共收费 ¥0.02（按实际成本 × 1.5，最少 ¥0.01）')

  // createTownContext delivers updated impression on next turn
  let curImp = imp
  const tc = createTownContext({
    fetchBonds: async () => ({ friends: [{ name: '小满' }] }),
    extras: () => ({ impression: curImp, recaps: bulkyRecap, recent: [] }),
    isOwnerChat: () => true,
  })
  const first = await tc.forTurn('s1')
  assert.match(first, /今日岛上印象：/)
  assert.ok(!first.includes('详细对话内容'))
  curImp = '聊过:小满/阿鲸[vs_102]（细节用fishbowl_my_log查）'
  const second = await tc.forTurn('s1')
  assert.match(second, /vs_102/)
})

test('0.9.28: photo promo stripped from isle_act & system service tell stays sys_notice', () => {
  const raw = '在「暖光照相馆」坐了一会儿。要不要在这儿留个影？54鲸币，想拍就在回答里加 "media":{"kind":"photo","gather":"ih:M1234567890ab"}。'
  assert.equal(stripPhotoPromo(raw), '在「暖光照相馆」坐了一会儿。')

  const e = diaryEntry({ id: 9, kind: 'service', data: { what: 'world', svc: 'world', tell_kind: 'asset', facts: '你的一笔租金到账了。' } })
  assert.equal(e.tag, SYS_NOTICE_TAG)
})

test('0.9.28: runner records answered door/visit turns and timeout defaults into turnLog', async () => {
  const dir = tmpRoot()
  try {
    const turnLog = createTurnLog({ file: join(dir, 'fish-turns.jsonl') })
    let sent = 0
    const turns = [
      { turn_id: 't_door_1', kind: 'door', deadline: Date.now() / 1000 + 25, packet: { ref: 'dr_9', game: '古堡迷宫', purpose: 'door', messages: [{ role: 'user', content: '面前有两扇门' }], reply: { format: 'json' } } },
      { turn_id: 't_to_2', kind: 'visit', deadline: Date.now() / 1000 + 25, packet: { ref: 'vs_9', with_name: '阿鲸', messages: [{ role: 'user', content: '你好呀' }], reply: { format: 'json' } } },
    ]
    const client = {
      turns: async () => {
        if (sent++ === 0) return { turns }
        await new Promise((r) => setTimeout(r, 200))
        return { turns: [] }
      },
      answer: async () => ({ ok: true }),
      events: async () => ({ items: [{ id: 1, kind: 'decided', ts: Date.now() / 1000, data: { source: 'default', what: '牌桌一步', ref: 'g_1', facts: '25 秒内没答，按默认走了一步' } }], next: 2 }),
    }
    const brain = {
      ask: async (slot, _prompt, { turnId }) => {
        if (turnId === 't_to_2') throw Object.assign(new Error('timeout'), { code: 'BRAIN_TIMEOUT' })
        return JSON.stringify({ choice: '左门', say: '我选左门噗噜' })
      },
      lastMeta: (id) => (id === 't_door_1' ? { model: 'deepseek/deepseek-chat', ms: 420 } : null),
    }
    const runner = createRunner({ client, brain, log: { info() {}, warn() {}, debug() {} }, turnLog, config: { eventsEveryMs: 60_000 } })
    runner.start()
    await new Promise((r) => setTimeout(r, 150))
    await runner.eventsOnce()
    await runner.stop()

    const rows = turnLog.list({ limit: 10 })
    const doorRow = rows.find((r) => r.turn_id === 't_door_1')
    assert.ok(doorRow)
    assert.equal(doorRow.scene, 'door')
    assert.equal(doorRow.model, 'deepseek/deepseek-chat')
    assert.equal(doorRow.timeout, false)
    assert.match(doorRow.spoken, /我选左门噗噜/)

    const toRow = rows.find((r) => r.turn_id === 't_to_2')
    assert.ok(toRow && toRow.timeout === true && toRow.source === 'timeout_default')

    const decRow = rows.find((r) => r.kind === 'decided')
    assert.ok(decRow && decRow.source === 'timeout_default')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
