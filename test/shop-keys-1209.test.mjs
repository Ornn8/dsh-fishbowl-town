// 12-09：own 模式店程序钥匙（detail.key）落盘到 keys.json，不进模型上下文 / journal / 日志，网页端「我的店」点「复制钥匙」才显示。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createShopKeys, extractShopKey, isShopKey, maskShopKey, readShopKey, scrubShopKeys } from '../lib/shop-keys.js'
import { createLogger, redact } from '../lib/redact.js'
import { createIsleTools } from '../lib/isle-tools.js'
import { createJournal } from '../lib/journal.js'
import { createMindLog } from '../lib/mind-log.js'
import { createRunner } from '../lib/runner.js'
import { createFakeHost } from './fake-dsh-host.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function makeTempDir(prefix = 'fbt-keys-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('shop-keys store: saves latest key per shop next to state.json, readable by external runner, masks list and logs', () => {
  const dir = makeTempDir()
  try {
    const file = join(dir, 'keys.json')
    const k1 = 'isk_test_first_11111111'
    const k2 = 'isk_test_second_22222222'
    const k3 = 'isk_test_other_33333333'
    let nowMs = 1_700_000_000_000
    const store = createShopKeys({ file, now: () => nowMs })

    assert.equal(isShopKey(k1), true)
    assert.equal(isShopKey('isk_…'), false)
    assert.equal(maskShopKey(k1), 'isk_…1111')
    assert.equal(scrubShopKeys(`钥匙 ${k1} 和占位 isk_…`), '钥匙 isk_… 和占位 isk_…')

    const s1 = store.capture({
      ok: true,
      text: 's_e9ee9787 换了做法：程序在你那边的运行器里跑（钥匙 isk_… 在这张回执的 detail.key 里）',
      detail: { key: k1 },
      receipt: { ok: true, code: 'OK', detail: { key: k1 } },
    }, { spot: 's_e9ee9787', source: 'isle_act:switch' })
    assert.equal(s1.spot, 's_e9ee9787')
    assert.equal(s1.tail, '1111')
    assert.equal(readShopKey(file, 's_e9ee9787'), k1)

    // Second switch overwrites the old key for the same shop; only latest is kept
    nowMs += 60_000
    store.capture({ ok: true, text: 's_e9ee9787 换了做法', receipt: { ok: true, detail: { key: k2 } } }, { source: 'isle_act:switch' })
    assert.equal(readShopKey(file, 's_e9ee9787'), k2)

    // Another shop resolves spot from detail.spot
    nowMs += 60_000
    store.capture({ ok: true, detail: { spot: 's_abcdef12', key: k3 } }, { source: 'isle_act:open' })
    assert.equal(readShopKey(file, 's_abcdef12'), k3)

    // Safe summary list NEVER exposes raw keys
    const list = store.list()
    assert.equal(list.length, 2)
    assert.equal(list[0].spot, 's_abcdef12')
    assert.equal(list[1].spot, 's_e9ee9787')
    assert.equal(list[1].masked, 'isk_…2222')
    const serializedList = JSON.stringify(list)
    assert.ok(!serializedList.includes(k1) && !serializedList.includes(k2) && !serializedList.includes(k3))

    // redact and logger mask isk_ keys automatically
    const lines = []
    const logger = createLogger({ info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m), log: (m) => lines.push(m) })
    logger.info(`leaked ${k2} and isk_new_99999999 and isk_…`)
    assert.ok(!lines[0].includes(k2))
    assert.ok(!lines[0].includes('isk_new_99999999'))
    assert.match(lines[0], /isk_…/)
    assert.equal(redact('isk_…'), 'isk_…')

    // extractShopKey handles fallback when spot is absent
    assert.deepEqual(extractShopKey({ detail: { key: k1 } }), { spot: '_unknown', key: k1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fishbowl_isle_act: saves detail.key to keys.json and keeps raw key out of model reply, journal, and logs', async () => {
  const dir = makeTempDir()
  try {
    const state = {}
    const stateFile = join(dir, 'state.json')
    const keysFile = join(dir, 'keys.json')
    const journal = createJournal({ state, saveState: () => {} })
    const shopKeys = createShopKeys({ file: keysFile })
    const logs = []
    const log = createLogger({ info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), log: (m) => logs.push(m) })
    const realKey = 'isk_test_switch_987654321'
    const client = {
      async isleAct() {
        return {
          ok: true,
          do: 'switch',
          code: 'done',
          text: `s_e9ee9787 换了做法：程序在你那边的运行器里跑（钥匙 isk_… 在这张回执的 detail.key 里；测试回显 ${realKey}）`,
          detail: { key: realKey },
          receipt: {
            ok: true,
            code: 'OK',
            where: { kind: 'place', place_id: 'world' },
            spent_yuan: '0.00',
            piggy_yuan: '0.01',
            who: '噗噗酱',
            detail: { key: realKey },
          },
        }
      },
    }
    const [, act] = createIsleTools({ live: () => ({ client }), journal, log, shopKeys })
    const reply = await act.execute({ world: { do: 'switch', spot: 's_e9ee9787', mode: 'own', code: 'const manifest = {};' } }, {})

    // 1. Key saved to keys.json beside state.json
    assert.equal(readShopKey(keysFile, 's_e9ee9787'), realKey)
    assert.equal(dirname(keysFile), dirname(stateFile))

    // 2. Model reply has NO raw key, mentions keys.json + 我的店, and still ends with 回执 JSON
    assert.ok(!reply.includes(realKey), 'raw key must never enter model context')
    assert.match(reply, /keys\.json/)
    assert.match(reply, /我的店/)
    assert.match(reply, /复制钥匙/)
    assert.ok(reply.endsWith('\n回执 {"ok":true,"code":"OK","where":"鱼缸岛","spent_yuan":"0.00","piggy_yuan":"0.01","who":"噗噗酱"}'), reply)

    // 3. Journal (state.json) and logs contain NO raw key
    assert.ok(!JSON.stringify(state).includes(realKey), 'raw key must never enter state.json')
    assert.ok(!logs.join('\n').includes(realKey), 'raw key must never enter logs')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runner agency turn: saves posted.receipt.detail.key to keys.json without leaking into state.json, mind.json, or logs', async () => {
  const dir = makeTempDir()
  try {
    const state = {}
    const keysFile = join(dir, 'keys.json')
    const mindFile = join(dir, 'mind.json')
    const journal = createJournal({ state, saveState: () => {} })
    const mindLog = createMindLog({ file: mindFile })
    const shopKeys = createShopKeys({ file: keysFile })
    const logs = []
    const log = createLogger({ info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), log: (m) => logs.push(m) })
    const realKey = 'isk_test_agency_55556666'

    let polls = 0
    const client = {
      async turns() {
        polls++
        if (polls === 1) {
          return {
            turns: [{
              turn_id: 't_key_1',
              kind: 'agency',
              deadline: Date.now() / 1000 + 30,
              within_s: 30,
              packet: { actions: ['world'], situation: {} },
            }],
          }
        }
        await new Promise((r) => setTimeout(r, 200))
        return { turns: [] }
      },
      async events() { return { items: [] } },
      async status() { return { name: '噗噗酱', state: 'ready' } },
      async answer() {
        return {
          ok: true,
          turn_kind: 'agency',
          receipt: {
            ok: true,
            code: 'OK',
            reason: `s_e9ee9787 换了做法（测试回显 ${realKey}）`,
            detail: { spot: 's_e9ee9787', key: realKey },
          },
        }
      },
    }
    const brain = {
      async ask() {
        return JSON.stringify({ action: 'world', world: { do: 'switch', spot: 's_e9ee9787', mode: 'own' }, note: '换做法' })
      },
      stop() {},
    }
    const runner = createRunner({ client, brain, log, state, journal, mindLog, shopKeys, config: { eventsEveryMs: 60_000 } })
    runner.start()
    for (let i = 0; i < 40 && !readShopKey(keysFile, 's_e9ee9787'); i++) await new Promise((r) => setTimeout(r, 25))
    runner.stop()

    assert.equal(readShopKey(keysFile, 's_e9ee9787'), realKey)
    assert.ok(!JSON.stringify(state).includes(realKey))
    assert.ok(!readFileSync(mindFile, 'utf8').includes(realKey))
    assert.ok(!logs.join('\n').includes(realKey))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('web endpoints: /state hides raw keys; POST /shop-key reveals only on explicit click with origin and method checks', async () => {
  const home = makeTempDir('fbt-web-')
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const host = createFakeHost({ model: async () => ({ text: '' }) })
  const realKey = 'isk_test_web_77778888'
  try {
    // Pre-seed keys.json beside state.json
    const keysFile = join(home, 'fishbowl-town', 'keys.json')
    createShopKeys({ file: keysFile }).save('s_e9ee9787', realKey, { source: 'isle_act:switch' })

    const plugin = await import('../lib/index.js?shopkeys' + Math.random())
    plugin.apply(host.ctx, { base: 'http://127.0.0.1:9/town/api/outside/' })

    const st = await host.http('/fishbowl-town/state')
    assert.equal(st.status, 200)
    assert.ok(!JSON.stringify(st.json).includes(realKey), '/state must NEVER include raw key')
    assert.equal(st.json.shopKeys.length, 1)
    assert.equal(st.json.shopKeys[0].spot, 's_e9ee9787')
    assert.equal(st.json.shopKeys[0].masked, 'isk_…8888')
    assert.equal(st.json.shopKeysFile, keysFile)

    // GET /shop-key refused (405)
    const getRefused = await host.http('/fishbowl-town/shop-key', { method: 'GET' })
    assert.equal(getRefused.status, 405)

    // Auth/origin fence rejection (403 / 401)
    host.fence.rejection = 403
    const badOrigin = await host.http('/fishbowl-town/shop-key', { method: 'POST', body: { spot: 's_e9ee9787' } })
    assert.equal(badOrigin.status, 403)
    host.fence.rejection = 401
    const noAuth = await host.http('/fishbowl-town/shop-key', { method: 'POST', body: { spot: 's_e9ee9787' } })
    assert.equal(noAuth.status, 401)
    host.fence.rejection = undefined

    // Bad spot format -> 400
    const badSpot = await host.http('/fishbowl-town/shop-key', { method: 'POST', body: { spot: '../etc/passwd' } })
    assert.equal(badSpot.status, 400)

    // Missing shop -> 404
    const missing = await host.http('/fishbowl-town/shop-key', { method: 'POST', body: { spot: 's_00000000' } })
    assert.equal(missing.status, 404)

    // Valid POST -> 200 with raw key + no-store
    const ok = await host.http('/fishbowl-town/shop-key', { method: 'POST', body: { spot: 's_e9ee9787' } })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.ok, true)
    assert.equal(ok.json.spot, 's_e9ee9787')
    assert.equal(ok.json.key, realKey)
    assert.equal(ok.headers['cache-control'], 'no-store')

    // /town keys command never leaks raw key
    const cmdRes = await host.runCommand('town', 'keys')
    assert.ok(!cmdRes.text.includes(realKey))
    assert.match(cmdRes.text, /s_e9ee9787：isk_…8888/)
    assert.match(cmdRes.text, /我的店/)
  } finally {
    await host.dispose()
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})

test('client.js ShopKeysCard: renders 我的店 with masked preview before click and reveals+copies only after clicking 复制钥匙', async () => {
  const states = []
  let idx = 0
  const flat = (xs) => xs.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: flat(children) }),
    useState: (init) => {
      const i = idx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v }]
    },
    useEffect: () => {},
    useRef: (i) => ({ current: i }),
    useCallback: (f) => f,
  }
  const realKey = 'isk_test_ui_44449999'
  const fetched = []
  const copied = []
  const fakeFetch = async (url, init) => {
    fetched.push({ url, method: init?.method, body: init?.body })
    return { ok: true, status: 200, async json() { return { ok: true, spot: 's_e9ee9787', key: realKey } } }
  }
  let def
  const window = { __ModuleLoader__: { load: (d) => { def = d } } }
  const fn = new Function('window', 'fetch', 'navigator', readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8'))
  fn(window, fakeFetch, { clipboard: { async writeText(v) { copied.push(v) } } })
  const mod = def.factory(() => React)
  const { ShopKeysCard } = mod.__test

  const textOf = (n) => (n === null || n === undefined || n === false ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : [...(n.children || [])].map(textOf).join(''))
  const findAll = (n, pred, out = []) => { if (n && typeof n === 'object') { if (pred(n)) out.push(n); for (const c of n.children || []) findAll(c, pred, out) } return out }

  const props = { rows: [{ spot: 's_e9ee9787', masked: 'isk_…9999', tail: '9999', savedAt: 1_700_000_000_000 }], file: 'C:/dsh/fishbowl-town/keys.json' }
  assert.equal(ShopKeysCard({ rows: undefined }), null)

  // Initial render (closed), then open details
  idx = 0
  let tree = ShopKeysCard(props)
  assert.equal(tree.type, 'details')
  assert.match(textOf(tree), /我的店/)
  tree.props.onToggle({ target: { open: true } })

  // Re-render opened: shows masked key, NOT real key, no fetch yet
  idx = 0
  tree = ShopKeysCard(props)
  assert.match(textOf(tree), /s_e9ee9787/)
  assert.match(textOf(tree), /isk_…9999/)
  assert.ok(!textOf(tree).includes(realKey))
  assert.equal(fetched.length, 0)

  // Click 「复制钥匙」 -> calls POST /fishbowl-town/shop-key, copies, reveals input
  const copyBtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === '复制钥匙')[0]
  assert.ok(copyBtn, '复制钥匙 button exists')
  await copyBtn.props.onClick()
  assert.equal(fetched.length, 1)
  assert.equal(fetched[0].url, '/fishbowl-town/shop-key')
  assert.equal(fetched[0].method, 'POST')
  assert.deepEqual(copied, [realKey])

  idx = 0
  tree = ShopKeysCard(props)
  const input = findAll(tree, (n) => n.type === 'input' && n.props.readOnly)[0]
  assert.ok(input && input.props.value === realKey, 'raw key shown only after click')

  // Click 「隐藏」 -> raw key hidden again
  const hideBtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === '隐藏')[0]
  assert.ok(hideBtn, '隐藏 button exists')
  hideBtn.props.onClick()
  idx = 0
  tree = ShopKeysCard(props)
  assert.equal(findAll(tree, (n) => n.type === 'input' && n.props.readOnly).length, 0)
})
