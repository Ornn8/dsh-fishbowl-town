// 0.9.22（#56 下一轮，汐、灯 11-27 第 3、7、8 条；协调 11-28）：
// 3  小镇代打的那几手（下一步回合的 packet.missed）记进这一局，标成「小镇代打」，不算她出的；
// 7  小镇替她定的事（事件 decided：source default / plan / auto）只记日志，不叫她开口；
// 8  盖楼出错带 searched_paths 和要找的文件名（Blender、recipe_to_blend.py、lot.json）；
// 另：小手机约见面 11-28 09:04 起对所有鱼开放，meet 的说明照小镇 phone.py _meet_at（in_hours 或 at "HH:MM"）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJournal } from '../lib/journal.js'
import { createRunner } from '../lib/runner.js'
import { recapGame } from '../lib/bridge.js'
import { describeEvent, isQuiet } from '../lib/events.js'
import { LAYER_FILE, SCRIPT_FILE, blenderText, createCobuild, createOwnerWords, findBlender, runBlender, searchedLine } from '../lib/cobuild.js'
import { MEET_DESCRIPTION, createSocialTools } from '../lib/social-tools.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = { info() {}, warn() {}, debug() {}, error() {} }
const options = '你是小雫，本局农民。\n引擎排好的选项（A最推荐）：\nA. A — 最小的压法\nB. 过 — 压了要拆牌'
const turn = (id, missed) => ({ turn_id: id, kind: 'game', deadline: Date.now() / 1000 + 25,
  packet: { ref: 'g_7', game: 'ddz', purpose: 'play', seat: 2, as: '小雫', messages: [{ role: 'system', content: '只输出JSON' }, { role: 'user', content: options }],
    reply: { format: 'json', hint: '{"pick":"A","say":"…"}', max_chars: 140 }, ...(missed ? { missed } : {}) } })

test('#3: the moves the town played for her (packet.missed) go into that game\'s record as 「小镇代打」, before her own move, not counted as hers', { timeout: 30_000 }, async () => {
  const state = {}
  const journal = createJournal({ state })
  let polled = 0
  const client = {
    async turns(_wait, signal) {
      polled++
      if (polled === 1) return { turns: [turn('ot_1', [{ cause: 'timeout', purpose: 'play', seq: 4, move: 'pass' }, { cause: 'invalid', purpose: 'play', seq: 6, move: '' }])] }
      await sleep(200); if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORTED' })
      return { turns: [] }
    },
    async answer() { return { ok: true } },
    async events() { return { next: 0, items: [] } },
  }
  const brain = { async ask() { return '{"pick":"A","say":"压"}' } }
  const runner = createRunner({ client, brain, log, journal, config: { eventsEveryMs: 60_000 } })
  runner.start()
  try {
    for (let i = 0; i < 100 && !(state.tables?.g_7?.moves?.length >= 3); i++) await sleep(50)
  } finally {
    await runner.stop()
  }
  const g = state.tables.g_7
  assert.deepEqual(g.moves.map((m) => [m.play, Boolean(m.auto)]), [['小镇代打：pass', true], ['小镇代打', true], ['A', false]])
  const t = journal.table('g_7')
  assert.match(t.note, /你自己出了 1 手/)                                        // only her own move
  assert.match(t.moves, /小镇代打：pass、小镇代打、A「压」/)
  const recap = recapGame({ title: '斗地主', moves: g.moves })
  assert.match(recap, /你出了 1 手（A）/)
  assert.match(recap, /小镇代打了 2 手/)
})

test('#3: no missed field, nothing new (old towns)', () => {
  const state = {}
  const journal = createJournal({ state })
  journal.autoMoves('g_1', undefined)
  journal.autoMoves('g_1', [])
  journal.autoMoves('', [{ move: 'pass' }])
  assert.equal(state.tables, undefined)
  journal.autoMoves('g_1', Array.from({ length: 9 }, () => ({ cause: 'timeout', move: 'pass' })))
  assert.equal(state.tables.g_1.moves.length, 4)                           // at most 4 per packet (the town keeps 4)
})

test('#7: decided is logged quietly with how it was decided and the facts', () => {
  const item = (source, what, facts) => ({ id: 9, kind: 'decided', ts: 1, data: { source, what, facts, ref: 'g_1', hour: 10 } })
  assert.equal(isQuiet(item('auto', '饭票换鲸币', 'x')), true)
  assert.equal(describeEvent(item('auto', '饭票换鲸币', '鲸币不够，小镇从饭票替你换了 13 鲸币：每枚 ¥0.0045，扣饭票 ¥0.0585')),
    '· 小镇替她定的事（小镇自动办的·饭票换鲸币）：鲸币不够，小镇从饭票替你换了 13 鲸币：每枚 ¥0.0045，扣饭票 ¥0.0585')
  assert.equal(describeEvent(item('default', '牌桌一步', '25 秒内没答，小镇按默认替你走了一步（斗地主）')),
    '· 小镇替她定的事（按默认·牌桌一步）：25 秒内没答，小镇按默认替你走了一步（斗地主）')
  assert.match(describeEvent(item('plan', '计划里的一站', '照你计划里写的，小镇在小镇饭馆替你买了「一碗热汤面」')), /（照她的计划·计划里的一站）/)
  assert.match(describeEvent(item('nope', '', '')), /^· 小镇替她定的事（小镇定的）$/)
})

test('#8: Blender not found says every place it looked and the file it looks for', async () => {
  const none = await findBlender({ configured: '/nowhere/blender', platform: 'linux', env: { PATH: '/a:/b:/c:/d:/e:/f' }, home: '', list: () => [], exists: () => false, version: async () => null })
  assert.ok(none.searched.includes('/nowhere/blender') && none.searched.includes('/usr/bin/blender') && none.searched.includes('/f/blender'))
  const t = blenderText(none, { configured: '/nowhere/blender', platform: 'linux' })
  const line = t.split('\n').pop()
  assert.match(line, /^searched_paths: \["\/nowhere\/blender",/)
  assert.match(line, /；要找的文件：blender（Blender 4\.2 或更新）；没找到：blender$/)
  assert.match(line, /（还有 \d+ 个没列）/)                                   // capped at 12
  const ok = await findBlender({ platform: 'linux', env: { PATH: '/b' }, home: '', list: () => [], exists: (p) => p === '/b/blender', version: async () => [5, 2, 0] })
  assert.doesNotMatch(blenderText(ok, { platform: 'linux' }), /searched_paths/)   // found: nothing extra
  assert.match(blenderText({ ok: false, why: 'none', searched: [] }), /没找到 Blender。/)   // old callers: as before
  assert.equal(searchedLine([], []), '')
  assert.equal(searchedLine(['C:\\B\\blender.exe'], ['blender.exe'], { missing: ['blender.exe'] }), 'searched_paths: ["C:\\\\B\\\\blender.exe"]；要找的文件：blender.exe；没找到：blender.exe')
})

test('#8: the plugin\'s own script missing is said plainly, Blender is not started', async () => {
  let spawned = 0
  const r = await runBlender({ blender: 'B', args: [], script: join(ROOT, 'lib', 'cobuild', 'gone.py'), spawnImpl: () => { spawned++ }, priority: () => {} })
  assert.equal(spawned, 0)
  assert.equal(r.ok, false)
  assert.match(r.why[0], /插件自带的脚本 gone\.py 不在 .*cobuild（插件装得不全，重新装一次插件）/)
})

test('#8: a make that fails carries the Blender, the script and lot.json it used, and which one is missing', async () => {
  const dir = join(ROOT, '.dshtest', 'plugin56b-make')
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  let clock = Date.now() + 60_000
  const now = () => (clock += 10)
  const blender = join(dir, 'blender.exe'); writeFileSync(blender, '')
  const town = { isleBuildGuide: async (lot) => ({ ok: true, lot, lot_name: '海边小屋地', text: '【建模说明】……', limits: {}, lot_json: { w: 12, d: 10 } }) }
  const cb = createCobuild({ dir, log, now, ownerWords: createOwnerWords({ now }), town: () => town, find: async () => ({ ok: true, path: blender, version: [5, 2, 4], why: '', searched: [blender] }),
    run: async () => ({ ok: false, result: null, why: ['第 1 个形状没有 type'] }), layerRun: async () => ({ ok: false, result: null, why: ['x'] }) })
  await cb.start({ lot: 'L-0107' })
  const lotJson = readdirLot(dir)
  rmSync(lotJson)                                                           // say the island's lot.json went missing
  const r = await cb.make({ recipe: { shapes: [{ type: 'box', pos: [0, 0, 0], size: [1, 1, 1] }] } })
  const line = r.text.split('\n').pop()
  assert.ok(r.text.includes('第 1 个形状没有 type'))
  assert.equal(line, `searched_paths: ${JSON.stringify([blender, SCRIPT_FILE, lotJson])}；要找的文件：blender.exe、recipe_to_blend.py、lot.json；没找到：lot.json`)
  assert.ok(LAYER_FILE.endsWith('owner_layer.py'))
  rmSync(dir, { recursive: true, force: true })
})

function readdirLot(dir) {
  const d = JSON.parse(readFileSync(join(dir, 'drafts.json'), 'utf8')).active
  return join(dir, d, 'lot.json')
}

test('小手机约见面：说明照小镇 _meet_at（in_hours 或 at "HH:MM"，北京时间，不到半小时挪到明天），不再说「新的见面先不约了」', () => {
  const tools = createSocialTools({ social: {} })
  const act = tools.find((t) => t.parameters?.properties?.meet)
  const meet = act.parameters.properties.meet
  assert.equal(meet.description, MEET_DESCRIPTION)
  assert.deepEqual(Object.keys(meet.properties), ['place', 'in_hours', 'at', 'what'])
  for (const w of ['in_hours', '"HH:MM"', '北京时间', '不到半小时', '明天', '两样都不写约不成', '0.5 到 48']) assert.ok(MEET_DESCRIPTION.includes(w), w)
  const all = JSON.stringify(tools.map((t) => [t.description, t.parameters]))
  assert.doesNotMatch(all, /新的见面先不约/)
})
