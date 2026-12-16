// 0.9.33（12-12 用户 WANG 来信）：DSH 桌面版 0.2.3-alpha.3 每次重启就把插件整套卸掉。
// 桌面版启动时把 profile package.json 里「file:/link: 开头、指向的不是目录」的依赖当孤儿卸掉；本地 .tgz 装的插件正是 file:<x>.tgz。
// 插件跑起来时把自己那一行改成同一版本的下载地址（lib/install-spec.js）；小镇预设改成插件运行时注册（lib/town-preset.js）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PKG, findProfileDir, healInstallSpec, localSpecTarget, pinnedUrls, strandedSpec } from '../lib/install-spec.js'
import { PRESET_ID, createTownPreset, townPresetDefinition } from '../lib/town-preset.js'
import { createFakeHost } from './fake-dsh-host.mjs'
import { createDshBrain } from '../lib/dsh-brain.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'orphan-1212')
const quiet = { info() {}, warn() {}, debug() {}, error() {} }

function profile(t, deps, { indent = 2 } = {}) {
  const dir = join(WORK, Math.random().toString(16).slice(2, 10), 'profiles', 'desktop')
  mkdirSync(join(dir, 'node_modules', PKG, 'lib'), { recursive: true })
  t.after(() => rmSync(WORK, { recursive: true, force: true }))
  const tgz = join(dir, '..', '..', `${PKG}-0.9.32.tgz`)
  writeFileSync(tgz, 'tgz')
  const pj = { name: 'dsh-profile-desktop', private: true, dependencies: deps(tgz.replace(/\\/g, '/')), dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PKG] } } }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pj, null, indent) + '\n')
  const me = join(dir, 'node_modules', PKG, 'lib', 'install-spec.js')
  writeFileSync(me, '')
  return { dir, tgz, me, read: () => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), raw: () => readFileSync(join(dir, 'package.json'), 'utf8') }
}

const heads = (ok) => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push([init?.method, url]); return { ok: ok(url) } }
  return { calls, fetchImpl }
}

test('what the desktop treats as a dangling local link: file:/link: whose target is not a directory', (t) => {
  const p = profile(t, () => ({}))
  const pj = (spec) => ({ dependencies: { [PKG]: spec } })
  assert.equal(strandedSpec(pj(`file:${p.tgz}`), p.dir), `file:${p.tgz}`, 'a local .tgz is a file, not a directory')
  assert.equal(strandedSpec(pj('link:C:/nowhere/at/all'), p.dir), 'link:C:/nowhere/at/all', 'a missing target')
  assert.equal(strandedSpec(pj(`link:${p.dir}`), p.dir), null, 'a directory link (a dev checkout) is left alone')
  assert.equal(strandedSpec(pj(`file:./node_modules/${PKG}`), p.dir), null, 'relative paths resolve against the profile')
  assert.equal(strandedSpec(pj('https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-latest.tgz'), p.dir), null)
  assert.equal(strandedSpec(pj('^0.9.32'), p.dir), null)
  assert.equal(strandedSpec({ dependencies: {} }, p.dir), null)
  assert.equal(localSpecTarget('file:///D:/x/y.tgz', p.dir), 'D:/x/y.tgz')
  assert.deepEqual(pinnedUrls('0.9.33'), [
    'https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-0.9.33.tgz',
    'https://github.com/Ornn8/dsh-fishbowl-town/releases/download/v0.9.33/dsh-fishbowl-town-0.9.33.tgz',
  ])
  assert.deepEqual(pinnedUrls(''), [])
  assert.deepEqual(pinnedUrls('0.9.33', { FISHBOWL_TOWN_PKG_BASE: 'http://127.0.0.1:18960/' }), ['http://127.0.0.1:18960/dsh-fishbowl-town-0.9.33.tgz'], 'local test server')
  assert.equal(pinnedUrls('0.9.33', { FISHBOWL_TOWN_PKG_BASE: 'http://evil.example/' })[0], 'https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-0.9.33.tgz', 'only 127.0.0.1')
})

test('the plugin finds the profile it is installed in from its own file', (t) => {
  const p = profile(t, (tgz) => ({ [PKG]: `file:${tgz}` }))
  assert.equal(findProfileDir(p.me), p.dir)
  assert.equal(findProfileDir(join(ROOT, 'lib', 'install-spec.js')), '', 'a dev checkout is not a profile')
})

test('a local .tgz install is rewritten to the same version\'s download address; nothing else in package.json changes', async (t) => {
  const p = profile(t, (tgz) => ({ 'other-plugin': 'file:C:/x/other.tgz', [PKG]: `file:${tgz}`, dshmarket: '^1.2.0' }))
  const before = p.read()
  const { calls, fetchImpl } = heads(() => true)
  const r = await healInstallSpec({ version: '0.9.33', file: p.me, fetchImpl, log: quiet })
  assert.equal(r.action, 'fixed')
  assert.equal(r.to, 'https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-0.9.33.tgz')
  assert.deepEqual(calls, [['HEAD', r.to]], 'the address is checked before it is written')
  const after = p.read()
  assert.equal(after.dependencies[PKG], r.to)
  assert.deepEqual({ ...after, dependencies: { ...after.dependencies, [PKG]: before.dependencies[PKG] } }, before, 'only our own line changed')
  assert.match(p.raw(), /^\{\n  "name"/, 'same indentation')
  assert.ok(p.raw().endsWith('}\n'), 'same trailing newline')
  assert.equal(strandedSpec(after, p.dir), null, 'the desktop no longer sees a dangling link')
  const again = await healInstallSpec({ version: '0.9.33', file: p.me, fetchImpl, log: quiet })
  assert.equal(again.action, 'none', 'second start: nothing to do')
})

test('the mirror is down: the GitHub release address; both down: package.json is not touched and the log says how to reinstall', async (t) => {
  const p = profile(t, (tgz) => ({ [PKG]: `file:${tgz}` }))
  const gh = heads((u) => u.startsWith('https://github.com/'))
  const r = await healInstallSpec({ version: '0.9.33', file: p.me, fetchImpl: gh.fetchImpl, log: quiet })
  assert.equal(r.to, 'https://github.com/Ornn8/dsh-fishbowl-town/releases/download/v0.9.33/dsh-fishbowl-town-0.9.33.tgz')

  const q = profile(t, (tgz) => ({ [PKG]: `file:${tgz}` }))
  const raw = q.raw()
  const warned = []
  const down = heads(() => false)
  const k = await healInstallSpec({ version: '0.9.33', file: q.me, fetchImpl: down.fetchImpl, log: { ...quiet, warn: (m) => warned.push(m) } })
  assert.equal(k.action, 'kept')
  assert.equal(q.raw(), raw, 'unchanged')
  assert.match(warned[0], /dsh-fishbowl-town-latest\.tgz/)
  const throws = await healInstallSpec({ version: '0.9.33', file: q.me, fetchImpl: async () => { throw new Error('offline') }, log: quiet })
  assert.equal(throws.action, 'kept')
})

test('installed from an address or a dev directory: nothing is fetched or written', async (t) => {
  const p = profile(t, () => ({ [PKG]: 'https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-latest.tgz' }))
  const { calls, fetchImpl } = heads(() => true)
  assert.equal((await healInstallSpec({ version: '0.9.33', file: p.me, fetchImpl, log: quiet })).action, 'none')
  assert.equal((await healInstallSpec({ version: '0.9.33', file: join(ROOT, 'lib', 'install-spec.js'), fetchImpl, log: quiet })).why, 'no-profile')
  assert.deepEqual(calls, [])
})

test('the bundle patch no longer declares an agent preset; the preset is the same definition, registered at run time', () => {
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n')
  assert.doesNotMatch(patch, /dsh-agent-preset|preset-fishbowl-town/)
  assert.match(patch, /- id: fishbowl-town\n\s+name: dsh-fishbowl-town/)
  const def = townPresetDefinition()
  assert.equal(def.id, PRESET_ID)
  assert.deepEqual(def.plugins, [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '{{fishbowl_town_persona}}', complete: true } }])
})

function presetHost(register) {
  const handlers = []
  const subs = []
  const ctx = {
    on(name, fn) { if (name === 'dispose') handlers.push(fn) },
    inject(deps, cb) {
      assert.deepEqual(deps, ['agentPresets'])
      const sub = { agentPresets: { register }, on(name, fn) { if (name === 'dispose') subs.push(fn) } }
      cb(sub)
    },
  }
  return { ctx, dispose: () => { for (const f of [...subs, ...handlers]) f() } }
}

test('the preset is registered through agentPresets and unregistered when the plugin unloads', async () => {
  const seen = []
  let off = 0
  const h = presetHost(async (def) => { seen.push(def.id); return async () => { off++ } })
  const p = createTownPreset({ ctx: h.ctx, log: quiet })
  assert.equal(await p.ready(1000), 'ready')
  assert.deepEqual(seen, [PRESET_ID])
  h.dispose()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(off, 1)
})

test('a preset of the same name already there (an old version, a hand-written profile patch) is used as it is', async () => {
  const h = presetHost(async () => { throw new Error('Duplicate agent preset: fishbowl-town') })
  assert.equal(await createTownPreset({ ctx: h.ctx, log: quiet }).ready(1000), 'shared')
  const bad = presetHost(async () => { throw new Error('row 1 names no plugin') })
  assert.equal(await createTownPreset({ ctx: bad.ctx, log: quiet }).ready(1000), 'failed')
})

test('a host without the preset service: absent at once, nothing waits', async () => {
  const p = createTownPreset({ ctx: { get: () => undefined, on() {} }, log: quiet })
  const t0 = Date.now()
  assert.equal(await p.ready(5000), 'absent')
  assert.ok(Date.now() - t0 < 100)
})

test('a town session is created only after the preset has settled (no race into the default preset)', async (t) => {
  const stateDir = join(WORK, Math.random().toString(16).slice(2, 10), 'fishbowl-town')
  mkdirSync(stateDir, { recursive: true })
  t.after(() => rmSync(WORK, { recursive: true, force: true }))
  const host = createFakeHost({ model: async () => '出石头', latencyMs: 2 })
  let release
  const gate = new Promise((r) => { release = r })
  const order = []
  const create = host.ctx.sessionController.create.bind(host.ctx.sessionController)
  host.ctx.sessionController.create = async (req) => { order.push('create:' + req.agentPreset); return create(req) }
  const state = {}
  const config = { preset: 'fishbowl-town', fastMode: true, presetReady: async () => { order.push('wait'); await gate; order.push('settled'); return 'ready' } }
  const brain = createDshBrain({ ctx: host.ctx, config, log: quiet, stateDir, state, saveState: () => {} })
  host.ctx.on('session/event', (s, e) => brain.onSessionEvent(s, e))
  const asked = brain.ask('game', '出什么', { timeoutMs: 5000 })
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(order, ['wait'], 'nothing created while the preset is pending')
  release()
  await asked
  assert.deepEqual(order, ['wait', 'settled', 'create:fishbowl-town'])
  assert.equal(state.sessions.game.fallbackPreset, undefined)
})
