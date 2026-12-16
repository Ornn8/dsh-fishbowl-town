// 0.9.35: guest/door preemption of wishPull, fishbowl_town_go receipt matching, owner_go source, deferred flag.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRunner } from '../lib/runner.js'
import { createSchedule } from '../lib/schedule.js'
import { createJournal } from '../lib/journal.js'
import { createChatDecide, wishPullDue, WISH_PULL_TRIES, NOTE_ASKING, NOTE_WAITING } from '../lib/chat-decide.js'
import { createChatTools } from '../lib/chat-tools.js'
import { createTownClient } from '../lib/town-client.js'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const log = { info() {}, warn() {}, error() {}, debug() {} }
const serviceTurn = (id, reasons) => ({
  turn_id: id, kind: 'agency',
  packet: {
    purpose: 'agency', reasons, actions: ['none'],
    isle: { within_s: 120, ask: { type: 'business' } },
    messages: [{ role: 'system', content: '按要求只交 JSON。' }, { role: 'user', content: '【等你回】客人来买东西。' }],
    reply: { format: 'json', max_chars: 1600, hint: '{"action":"none"}' },
  },
})

async function runServiceTurns(turns, { now, state = {}, setup, brainAsk } = {}) {
  const journal = createJournal({ state, now })
  setup?.(journal)
  const schedule = createSchedule({ state, getConfig: () => ({}), now })
  const chatDecide = createChatDecide({ brain: { async ask() { return '' } }, journal, log, state, now, chatLink: { mainChat: () => ({ sid: 'm' }) } })
  const queue = [...turns]
  let answered = 0
  let finished = 0
  const brain = {
    async ask(slot, prompt, opts) {
      if (brainAsk) return brainAsk(slot, prompt, opts)
      return JSON.stringify({ action: 'none', world: { do: 'reply', event: 1 } })
    },
  }
  const client = {
    async turns(_wait, signal) {
      if (queue.length) {
        const next = queue.shift()
        return { turns: [next] }
      }
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return { turns: [] }
    },
    async events() { return { next: 0, items: [] } },
    async answer() { answered++; return { ok: true, receipt: { ok: true } } },
  }
  const runner = createRunner({
    client, brain, schedule, journal, chatDecide, state, log, now,
    onDecided() { finished++ },
  })
  runner.start()
  try {
    const target = brainAsk ? 0 : turns.length
    for (let i = 0; i < 200 && (target ? finished < target : runner.stats.late < turns.length); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    await runner.stop()
  }
  return { journal, state, answered, runner }
}

for (const reason of ['guest', 'door']) {
  test(`item 2: ${reason} turn preempting wishPulled clears pulled and schedules retry in 60s`, async () => {
    let clock = Date.UTC(2026, 11, 17, 4, 0, 0)
    const now = () => clock
    const { journal } = await runServiceTurns([serviceTurn('t_srv_1', [reason, 'pulled'])], {
      now,
      setup(j) {
        j.wish('去镜湖看球', { own: true })
        clock += 70_000
        j.wishPulled(j.wishState().ts)
        assert.ok(j.wishState().pulled, 'precondition: pulled is set')
        assert.equal(wishPullDue(j.wishState(), { now: clock + 120_000, due: 0 }), false)
        clock += 5_000
      },
    })
    assert.equal(journal.pendingWish(), '去镜湖看球')
    const w = journal.wishState()
    assert.equal(w.pulled, undefined, 'pulled must be cleared after service turn')
    assert.equal(w.pullTries, 1)
    assert.equal(w.pullAfter, clock + 60_000)
    assert.equal(wishPullDue(w, { now: clock + 59_999, due: 0 }), false, 'must wait 60s before re-pulling')
    assert.equal(wishPullDue(w, { now: clock + 60_000, due: 0 }), true, 're-pull becomes due at +60s')
  })
}

test('item 2: repeated guest/door preemption is capped by WISH_PULL_TRIES (cannot spam)', async () => {
  let clock = Date.UTC(2026, 11, 17, 4, 0, 0)
  const now = () => clock
  const state = {}
  const journal0 = createJournal({ state, now })
  journal0.wish('去镜湖看球', { own: true })
  const wishTs = journal0.wishState().ts

  for (let attempt = 1; attempt <= WISH_PULL_TRIES; attempt++) {
    clock += 70_000
    assert.equal(wishPullDue(journal0.wishState(), { now: clock, due: 0 }), true, `attempt ${attempt} should be due`)
    journal0.wishPulled(wishTs)
    clock += 2_000
    const { journal } = await runServiceTurns([serviceTurn(`t_cap_${attempt}`, [attempt % 2 ? 'guest' : 'door', 'pulled'])], { now, state })
    const w = journal.wishState()
    assert.equal(w.pulled, undefined)
    assert.equal(w.pullTries, attempt)
    assert.equal(w.pullAfter, clock + 60_000)
  }

  clock += 600_000
  assert.equal(wishPullDue(journal0.wishState(), { now: clock, due: 0 }), false, 'stopped after WISH_PULL_TRIES')
})

test('item 2: guest turn when wish was NOT pulled does not consume pullTries', async () => {
  let clock = Date.UTC(2026, 11, 17, 4, 0, 0)
  const now = () => clock
  const { journal } = await runServiceTurns([serviceTurn('t_unpulled', ['guest'])], {
    now,
    setup(j) { j.wish('去镜湖看球', { own: true }) },
  })
  const w = journal.wishState()
  assert.equal(w.pulled, undefined)
  assert.equal(w.pullTries, undefined)
  assert.equal(w.pullAfter, undefined)
})

test('item 2: guest turn timing out still releases pulled with 60s backoff', async () => {
  let clock = Date.UTC(2026, 11, 17, 4, 0, 0)
  const now = () => clock
  const { journal } = await runServiceTurns([serviceTurn('t_timeout', ['guest', 'pulled'])], {
    now,
    setup(j) {
      j.wish('去镜湖看球', { own: true })
      clock += 70_000
      j.wishPulled(j.wishState().ts)
    },
    async brainAsk() {
      const err = new Error('timeout')
      err.code = 'BRAIN_TIMEOUT'
      throw err
    },
  })
  const w = journal.wishState()
  assert.equal(w.pulled, undefined)
  assert.equal(w.pullTries, 1)
  assert.equal(w.pullAfter, clock + 60_000)
})

test('item 3: fishbowl_town_go skips a guest turn and waits for the decision matching this wish ts', async () => {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = {
    status: async () => ({ outside_state: 'in_town', now_line: '往镜湖走' }),
    agency: async () => {
      const wishTs = state.ownerWish.ts
      // First: a guest service turn finishes (preserveWish: true -> no wish / wishTs)
      journal.decision({ action: 'none', world: { do: 'reply', event: 1 } }, { turnId: 'ot_guest', wish: null, preserveWish: true })
      // Shortly after: the real execution turn for this wish finishes
      setTimeout(() => {
        journal.decision(
          { action: 'none', plan: { doing: '去镜湖看球', stops: [{ go: '镜湖', do: 'look', stay: 20 }] } },
          { turnId: 'ot_plan', wish: { ts: wishTs, verdict: 'done' } },
        )
      }, 40)
      return { ok: true }
    },
  }
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱', pollMs: 20 }).find((t) => t.name === 'fishbowl_town_go')
  const out = await go.execute({ plan: '去镜湖看球' }, { signal: AbortSignal.timeout(2000) })
  assert.match(out, /往镜湖去/)
  assert.doesNotMatch(out, /什么都不做，歇着/)
})

test('item 3: fishbowl_town_go skips guest turn and on timeout returns the original waiting message (not 「什么都不做，歇着」)', async () => {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = {
    status: async () => ({ outside_state: 'in_town', now_line: '在店里' }),
    agency: async () => {
      // Only a guest service turn happens while waiting
      journal.decision({ action: 'none', world: { do: 'reply', event: 2 } }, { turnId: 'ot_guest2', wish: null, preserveWish: true })
      return { ok: true }
    },
  }
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱', waitDecisionMs: 80, pollMs: 20 }).find((t) => t.name === 'fishbowl_town_go')
  const out = await go.execute({ plan: '去港口等船' }, {})
  assert.match(out, /已经请小镇给你一个拿主意的机会/)
  assert.doesNotMatch(out, /什么都不做，歇着/)
  assert.equal(journal.pendingWish(), '去港口等船', 'wish still pending after guest turn')
})

test('item 3: fishbowl_town_go ignores a decision carrying a different wish ts', async () => {
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const client = {
    status: async () => ({ outside_state: 'in_town', now_line: '在广场' }),
    agency: async () => {
      // Simulate a decision entry with an older wishTs slipping into the journal after asked
      state.journal.unshift({ ts: Date.now(), kind: 'decision', action: 'none', wish: '旧打算', wishTs: state.ownerWish.ts - 5000 })
      return { ok: true }
    },
  }
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱', waitDecisionMs: 80, pollMs: 20 }).find((t) => t.name === 'fishbowl_town_go')
  const out = await go.execute({ plan: '新打算' }, {})
  assert.match(out, /已经请小镇给你一个拿主意的机会/)
  assert.doesNotMatch(out, /什么都不做，歇着/)
})

test('item 4: town-client agency() defaults to {} and forwards { source: "owner_go" } when passed', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const client = createTownClient({ base: 'http://127.0.0.1:1/town/api/outside/', code: 'fbo_test', fetchImpl })
  await client.agency()
  await client.agency({ source: 'owner_go' })
  assert.deepEqual(bodies, [{}, { source: 'owner_go' }])
})

test('item 4: only fishbowl_town_go sends { source: "owner_go" }; startup/reconnect/wishPull stay empty {}', async () => {
  const sent = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/status')) return new Response(JSON.stringify({ outside_state: 'in_town', now_line: '在家' }), { status: 200 })
    if (u.endsWith('/agency')) {
      sent.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const client = createTownClient({ base: 'http://127.0.0.1:1/town/api/outside/', code: 'fbo_test', fetchImpl })
  const state = {}
  const journal = createJournal({ state, saveState: () => {} })
  const go = createChatTools({ log, journal, state, live: () => ({ client }), herName: () => '小爱', waitDecisionMs: 40, pollMs: 20 }).find((t) => t.name === 'fishbowl_town_go')
  await go.execute({ plan: '去镜湖' }, {})
  assert.deepEqual(sent, [{ source: 'owner_go' }])

  // Runner startup pull must send empty {}
  const startSent = []
  const runnerClient = {
    async turns(_w, signal) {
      if (!runnerClient._once) { runnerClient._once = true; return { turns: [] } }
      if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', r, { once: true }))
      return { turns: [] }
    },
    async events() { return { next: 0, items: [] } },
    async agency(...args) { startSent.push(args); return { ok: true } },
  }
  const runner = createRunner({ client: runnerClient, brain: { async ask() { return '' } }, log, state: {}, config: { eventsEveryMs: 60_000 } })
  runner.start()
  try {
    for (let i = 0; i < 100 && !startSent.length; i++) await new Promise((r) => setTimeout(r, 10))
  } finally {
    await runner.stop()
  }
  assert.deepEqual(startSent, [[]], 'runner startup pull calls client.agency() with no args')

  // Verify lib/index.js reconnect & wishPull calls stay empty client.agency()
  const idx = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')
  const idxCalls = [...idx.matchAll(/client\.agency\(([^)]*)\)/g)].map((m) => m[1].trim())
  assert.ok(idxCalls.length >= 2, 'index.js has reconnect and wishPull agency calls')
  assert.ok(idxCalls.every((a) => a === ''), `index.js agency calls must be empty, got: ${JSON.stringify(idxCalls)}`)
})

test('item 5: chat-decide plugin answers carry deferred: true and keep exact NOTE_ASKING / NOTE_WAITING text', async () => {
  const state = {}
  const journal = createJournal({ state })
  let clock = Date.UTC(2026, 11, 17, 4, 0, 0)
  const chatLink = { mainChat: () => ({ sid: 'm' }), ownerIdleMs: () => 600_000, ownerLife: () => [] }
  const brain = { async ask() { return '还在想' } }
  const d = createChatDecide({ brain, chatLink, journal, log, config: {}, state, now: () => clock })
  const turn = (id, reasons = ['idle']) => ({ turn_id: id, kind: 'agency', packet: { purpose: 'agency', reasons, messages: [{ role: 'user', content: '在岛上' }] } })

  const askAns = JSON.parse(d.route(turn('a1')).answer)
  assert.deepEqual(askAns, { action: 'none', next_wake: 8, note: '在聊天里想想接下来去哪', deferred: true })
  assert.equal(NOTE_ASKING, '在聊天里想想接下来去哪')

  // While busy: also deferred: true with NOTE_ASKING
  const busyAns = JSON.parse(d.route(turn('a_busy')).answer)
  assert.deepEqual(busyAns, { action: 'none', next_wake: 5, note: '在聊天里想想接下来去哪', deferred: true })

  for (let i = 0; i < 30 && d.busy; i++) await new Promise((r) => setTimeout(r, 5))

  // Inside interval, non-wake: NOTE_WAITING with deferred: true
  clock += 10 * 60_000
  const waitAns = JSON.parse(d.route(turn('a2', ['idle'])).answer)
  assert.equal(waitAns.action, 'none')
  assert.equal(waitAns.note, '等聊天里的鱼定接下来做什么')
  assert.equal(NOTE_WAITING, '等聊天里的鱼定接下来做什么')
  assert.equal(waitAns.deferred, true)

  // Quiet follow-up wake: NOTE_WAITING with deferred: true
  const quietRoute = d.route(turn('a3', ['wake']))
  assert.equal(quietRoute.quiet, true)
  const quietAns = JSON.parse(quietRoute.answer)
  assert.equal(quietAns.note, NOTE_WAITING)
  assert.equal(quietAns.deferred, true)
})
