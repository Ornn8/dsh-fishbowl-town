// Offline regression checks. Exercise the route, prompt, posted answer and journal together.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/runner.js'
import { createSchedule } from '../lib/schedule.js'
import { createJournal } from '../lib/journal.js'
import { createChatDecide } from '../lib/chat-decide.js'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const plan = { action: 'none', plan: { doing: '去镜湖看球', stops: [{ go: '镜湖', do: 'look', stay: 20 }] } }
const agency = (reasons, type = 'business') => ({
  turn_id: 't_' + reasons.join('_'), kind: 'agency',
  packet: { purpose: 'agency', reasons, actions: ['none'],
    isle: { within_s: 120, ask: { type, min: 15, max: 60, stops: 5 } },
    messages: [{ role: 'system', content: '按要求只交 JSON。' }, { role: 'user', content: '在岛上。' }],
    reply: { format: 'json', max_chars: 1600, hint: type === 'plan' ? JSON.stringify(plan) : '{"action":"none"}' } },
})

async function once(turn, reply, { pending, onPost, state = {}, config = {} } = {}) {
  const journal = createJournal({ state })
  if (pending) journal.wish(pending, { own: true })
  const schedule = createSchedule({ state, getConfig: () => config })
  const prompts = []
  const brain = { async ask(_slot, prompt) {
    prompts.push(prompt)
    return prompt.includes('【鱼缸小镇插件 · 问你】') ? '【小镇打算】去镜湖看球' : JSON.stringify(reply)
  } }
  const chatDecide = createChatDecide({ brain, journal, log, state, config, chatLink: { mainChat: () => ({ sid: 'm' }) } })
  let sent = false, posted
  const client = {
    async turns(_wait, signal) {
      if (!sent) { sent = true; return { turns: [turn] } }
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      return { turns: [] }
    },
    async events() { return { next: 0, items: [] } },
    async answer(id, body) {
      posted = JSON.parse(body)
      onPost?.(journal)
      return { ok: true, receipt: { ok: true } }
    },
  }
  const runner = createRunner({ client, brain, schedule, journal, chatDecide, state, log })
  runner.start()
  try {
    for (let i = 0; i < 100 && !posted; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(posted, 'no answer received')
  } finally { await runner.stop() }
  return { posted, journal, prompts, state, chatDecide }
}

for (const [reason, world] of [['guest', { do: 'reply', event: 1 }], ['door', { do: 'door_step', run: 'r1', choice: 'a' }]]) {
  test(reason + ' is logged without consuming a separate pending plan', async () => {
    const reply = { action: 'none', world }
    const pending = '去镜湖看球'
    const result = await once(agency([reason, 'wake']), reply, { pending })
    assert.deepEqual(result.posted.world, world)
    assert.equal(result.journal.pendingWish(), pending)
    assert.equal(result.journal.decisionsSince(0).length, 1)
    assert.equal(result.journal.decisionsSince(0)[0].wish, undefined)
    assert.doesNotMatch(result.prompts[0], /【你自己定的打算】/)
    assert.deepEqual(result.chatDecide.route(agency(['wake'], 'plan')), { role: 'execute' })
  })
}

test('a wish arriving while a turn is being posted belongs to the next turn', async () => {
  const result = await once(agency(['invited']), { action: 'none' }, {
    onPost: j => j.wish('去港口等船', { own: true }),
  })
  assert.equal(result.journal.pendingWish(), '去港口等船')
})

test('a due island plan is posted in this turn, without the separate eight-minute retry', async () => {
  const result = await once(agency(['wake', 'isle_plan'], 'plan'), plan)
  assert.deepEqual(result.posted, plan)
  assert.equal(result.prompts.length, 1)
  assert.match(result.prompts[0], /plan.*stops/)
  assert.ok(result.state.chatDecideAt)
  assert.equal(result.state.askFollow, undefined)
  assert.equal(result.journal.pendingWish(), '')
})

test('an already held plan still takes the execution route', async () => {
  const result = await once(agency(['wake', 'isle_plan'], 'plan'), plan, { pending: '去镜湖看球' })
  assert.match(result.prompts[0], /照你定的去做/)
  assert.equal(result.posted.plan.stops[0].go, '镜湖')
  assert.equal(result.journal.pendingWish(), '')
})

test('the owner minimum gap is checked before direct island planning', async () => {
  const result = await once(agency(['wake', 'isle_plan'], 'plan'), plan, {
    state: { wake: { lastAsk: Date.now() } }, config: { wakeMinMinutes: 30 },
  })
  assert.equal(result.prompts.length, 0)
  assert.equal(result.posted.next_wake, 30)
})

test('a plan without the longer island deadline keeps the old scheduling path', async () => {
  const turn = agency(['wake', 'isle_plan'], 'plan')
  delete turn.packet.isle.within_s
  const result = await once(turn, plan)
  assert.equal(result.posted.next_wake, 8)
  assert.equal(result.prompts.length, 1)
  assert.match(result.prompts[0], /【鱼缸小镇插件 · 问你】/)
})

test('a separate service reply cannot mark an old wish as blocked', async () => {
  const result = await once(agency(['guest']), { action: 'none', note: '办不了：商品卖完了', wish: 'blocked' }, { pending: '去港口等船' })
  assert.equal(result.journal.pendingWish(), '去港口等船')
  assert.equal(result.journal.wishState().st, 'pending')
})

test('ordinary island look inside the configured interval still waits', async () => {
  const result = await once(agency(['isle_look'], 'plan'), plan, {
    state: { chatDecideAt: Date.now() - 30 * 60_000 }, config: { decideEveryMinutes: 120 },
  })
  assert.equal(result.prompts.length, 0)
  assert.equal(result.posted.next_wake, 90)
})
