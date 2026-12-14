import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDivisionLine } from '../lib/old-town.js'
import { createFakeHost } from './fake-dsh-host.mjs'
import { apply } from '../lib/index.js'

test('address distinguishes a visit flag, a name, and a missing destination', async () => {
  const line = createDivisionLine()
  const base = { home_division: '南港坊', division: '东滩镇' }
  for (const visiting_div of [true, 1, '东滩镇']) {
    assert.equal(await line(null, { isle: { ...base, visiting_div } }), '南港坊住户 · 在东滩镇串门')
  }
  for (const row of [base, { ...base, visiting_div: false }, { ...base, visiting_div: '南港坊' },
    { home_division: '南港坊', visiting_div: 1 }]) {
    assert.equal(await line(null, row), '南港坊住户')
  }
  assert.equal(await line(null, { card: { home_division: '南港坊' } }), '南港坊住户')
  assert.equal(await line(null, { visiting_div: 1, division: '东滩镇' }), '')
})

test('older outside status reads the district header once per client, never guesses from shop text', async () => {
  const line = createDivisionLine()
  const st = { isle: { here: true } }
  const calls = []
  const a = { async isleLook(read) { calls.push(read); return { text: '你落户在「南港坊」（坊）（你此刻在东滩镇串门）\n住户：3 条' } } }
  assert.equal(await line(a, null), '')
  assert.equal(await line(a, { isle: { open: false, here: true } }), '')
  assert.equal(await line(a, st), '南港坊住户 · 在东滩镇串门')
  assert.equal(await line(a, st), '南港坊住户 · 在东滩镇串门')
  assert.deepEqual(calls, [{ topic: '本区' }])
  for (const [result, expected] of [
    [{ text: '你落户在「东滩镇」（镇）' }, '东滩镇住户'],
    [{ text: '没有落户\n你落户在「店名」（坊）' }, ''],
    [{ ok: false, text: '你落户在「东滩镇」（镇）' }, ''],
  ]) assert.equal(await line({ isleLook: async () => result }, st), expected)
  assert.equal(await line({ isleLook: async () => { throw new Error('unavailable') } }, st), '')
})

test('both registered /town commands show a current address and drop the visit on return', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'town-district-'))
  const host = createFakeHost({ model: async () => '{}' })
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    await host.dispose()
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(home, { recursive: true, force: true })
  })
  const st = { name: '小鱼', home_division: '南港坊', visiting_div: 1, division: '东滩镇' }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname
    if (path.endsWith('/turns')) await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    return Response.json(path.endsWith('/status') ? st : { ok: true, items: [], turns: [] })
  })
  apply(host.ctx, { code: 'fbo_local_test_only', base: 'http://127.0.0.1:18931/town/api/outside/', checkLatest: false })
  for (const expected of ['南港坊住户 · 在东滩镇串门', '南港坊住户']) {
    for (const verb of ['card', 'status']) {
      const r = await host.runCommand('town', verb)
      assert.equal(r.kind, 'success')
      assert.equal(r.text.split('\n').filter(s => s.includes('住户')).join('\n'), expected)
    }
    delete st.visiting_div
  }
})
