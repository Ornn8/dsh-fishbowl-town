// 0.9.22（主人 11-28：朋友叫她的回合当场办，不被「两小时内只想一次」挡掉）：小镇标 friend_call 的回合当场用小镇会话替她定
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createChatDecide, decidedLine, NOTE_ASKING, PLAN_MARK } from '../lib/chat-decide.js'
import { buildTurnPrompt } from '../lib/prompt.js'
import { whyText } from '../lib/mind-log.js'
import { createJournal } from '../lib/journal.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = { info() {}, warn() {}, debug() {}, error() {} }
const turn = (id, reasons) => ({ turn_id: id, kind: 'agency', deadline: Date.now() / 1000 + 25,
  packet: { purpose: 'agency', reasons, isle: { ask: { type: 'wake' } }, messages: [{ role: 'system', content: '拿主意的规则' },
    { role: 'user', content: '{"这会儿": "阿鲸在小茶馆，要不要过去一起？"}' }], reply: { format: 'json', hint: '{"action":"none"}', max_chars: 400 } } })

function world({ chat = true } = {}) {
  let t = 1_800_000_000_000
  const state = {}
  const journal = createJournal({ state, now: () => t })
  const asked = []
  const brain = { async ask(_slot, text) { asked.push(text); return `好呀\n${PLAN_MARK}去小茶馆` } }
  const chatLink = { mainChat: () => (chat ? { sid: 'main-1' } : null), ownerIdleMs: () => 10 * 60_000, ownerLife: () => [] }
  const notes = []
  const decide = createChatDecide({ brain, chatLink, journal, log, config: {}, state, now: () => t,
    diary: { note: (line) => notes.push(line) } })
  return { state, journal, asked, decide, notes, later: (min) => { t += min * 60_000 } }
}

test('a friend-call turn that falls due for the chat question is answered at once; the question moves to the next turn', async () => {
  const w = world()
  assert.deepEqual(w.decide.route(turn('f1', ['friend_call', 'wake'])), { role: 'friend' })
  await sleep(10)
  assert.equal(w.asked.length, 0, 'no chat question on her friend\'s turn')
  assert.equal(w.state.chatDecideAt, undefined)
  const next = w.decide.route(turn('f2', ['isle_plan', 'wake']))               // still due: now it is asked
  assert.equal(JSON.parse(next.answer).note, NOTE_ASKING)
  for (let i = 0; i < 20 && w.decide.busy; i++) await sleep(5)
  assert.equal(w.asked.length, 1)
})

test('a friend-call turn while she is being asked, or within the two hours, is answered at once too', async () => {
  const w = world()
  w.decide.route(turn('a1', ['isle_plan', 'wake']))                             // the chat question goes out
  assert.deepEqual(w.decide.route(turn('f1', ['friend_call', 'wake'])), { role: 'friend' }, 'while she is being asked')
  for (let i = 0; i < 20 && w.decide.busy; i++) await sleep(5)
  w.later(30)
  assert.deepEqual(w.decide.route(turn('f2', ['friend_call', 'world'])), { role: 'execute' }, 'her own plan first: that call answers the friend too')
  const w2 = world()
  w2.state.chatDecideAt = 1_800_000_000_000 - 30 * 60_000
  assert.deepEqual(w2.decide.route(turn('f3', ['friend_call', 'world'])), { role: 'friend' }, 'not 「等聊天里的她定」 without wake either')
  assert.ok(w2.decide.route(turn('x1', ['world'])).answer, 'a turn without the mark is as before')
})

test('urgent reasons keep their rules; without a main chat the town session decides as before', () => {
  assert.deepEqual(world().decide.route(turn('u1', ['friend_call', 'invited', 'wake'])), { role: 'rules' })
  assert.equal(world({ chat: false }).decide.route(turn('n1', ['friend_call', 'wake'])), null)
})

test('the town session hears a friend is calling; her chat and the mind log say so', () => {
  const p = buildTurnPrompt(turn('p1', ['friend_call', 'wake']), { role: 'friend' })
  const text = typeof p === 'string' ? p : p.prompt || p.text || JSON.stringify(p)
  assert.match(text, /有朋友叫你/)
  assert.match(text, /「这会儿」那一行/)
  assert.doesNotMatch(text, /你自己定的时间到了/)
  const w = world()
  w.decide.after('friend', { action: 'none', note: '过去坐坐' })
  assert.match(w.notes[0], /^有朋友叫你，小镇那边当场替你定了/)
  assert.match(decidedLine('wake', { action: 'none' }), /^你自己定的时间到了/)
  assert.match(whyText(turn('w1', ['friend_call', 'wake']), 'friend'), /朋友叫她/)
})
