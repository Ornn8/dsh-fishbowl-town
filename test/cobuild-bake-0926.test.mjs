// 0.9.26 室内光照图（小镇 12-04 feat/1205-inside-bake；和 AstrBot 插件 0.4.22 tests/test_bake_0422.py 同一套）：主人说「交吧」以后，插件先在本机后台
// 把要交的那一版烘一遍（recipe_to_blend.py --bake-glb），烘好自动交、告诉她；烘不成交没烘的那一版、说为什么；烘的时候主人说不做了就不交；
// 插件重启了接着烘，两次不成交没烘的；no_bake=true 当场交。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BAKE_GRACE_S, BAKE_S, SCRIPT_FILE, blenderThreads, createCobuild, createOwnerWords } from '../lib/cobuild.js'
import { createBuildTool } from '../lib/cobuild-tool.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'cobuild-bake')
const quiet = { info() {}, warn() {}, debug() {} }
const OWNER = 's-owner'
const ROOM = { foot: [-4, -3, 4, 3], h: 3.2, floor: 2, floors: 3, area_m2: 48, door: null, limits: { tris: 144000, kb: 19660, tex_n: 5, tex_px: 2048 } }
const INSIDE = { room: { floor: { material: 'wood' }, walls: { material: 'plaster' } }, shapes: [], lights: [{ at: [0, 2.7, 0], power: 150 }] }
const LM = { px: 512, kb: 140, secs: 48.2, cm: 3.1, exposure: 0.7 }
const argOf = (args, k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }

function setup(name, mode = 'ok') {
  const dir = join(WORK, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  let clock = Date.now() + 60_000
  const now = () => (clock += 10)
  const told = [], sent = [], bakes = []
  let release = () => {}
  const gate = mode === 'held' ? new Promise((r) => { release = r }) : Promise.resolve()
  const run = async ({ args, timeoutMs }) => {
    if (args[0] === '--bake-glb') {
      bakes.push({ args, timeoutMs })
      await gate
      const src = readFileSync(args[1])
      if (mode === 'crash') return { ok: false, result: null, why: [`Blender 超过 ${BAKE_S + BAKE_GRACE_S} 秒还没做完，停掉了（楼太复杂，或者这台电脑太忙）`], killed: true }
      writeFileSync(argOf(args, '--out-glb'), mode === 'ok' || mode === 'held' ? Buffer.concat([Buffer.from('glTF LIT '), src]) : src)
      const result = mode === 'ok' || mode === 'held'
        ? { ok: true, mode: 'bake', inside: true, numbers: { kb: 230, floor: 2, lightmap: LM }, problems: [], notes: ['烘了光照图：512 × 512 像素、140 KB'] }
        : { ok: true, mode: 'bake', inside: true, numbers: { kb: 90, floor: 2 }, problems: [], notes: [`没烘光照图：${BAKE_S} 秒内没烘完（这台电脑慢一些），交的是没烘的那一版`] }
      return { ok: true, result, why: [] }
    }
    const text = readFileSync(argOf(args, '--recipe') || argOf(args, '--from-blend'), 'utf8')
    writeFileSync(argOf(args, '--out-glb'), 'glTF ' + text)
    if (argOf(args, '--out-blend')) writeFileSync(argOf(args, '--out-blend'), 'BLEND ' + text)
    const pv = argOf(args, '--previews')
    if (pv) for (const k of ['front', 'three_quarter', 'top']) writeFileSync(join(pv, k + '.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const room = JSON.parse(readFileSync(argOf(args, '--room'), 'utf8'))
    return { ok: true, result: { ok: true, inside: true, mode: 'recipe', numbers: { bbox: room.foot, tris: 1200, kb: 90, textures: [], lights: 1, shapes: 0, floor: room.floor, room: room.foot, room_h: room.h, points: {} }, problems: [], notes: [], secs: 1 }, why: [] }
  }
  const town = {
    isleInteriorGuide: async (lot, floor) => ({ ok: true, lot, lot_name: '海边小屋地', floor, floors: 3, text: '室内说明……', room_json: { ...ROOM, floor }, limits: { ...ROOM.limits, in_mb: 64, floors: 3, area_m2: 48 } }),
    isleInterior: async (body) => { sent.push(body); return { ok: true, code: 'measuring', iid: 'Iabc123456', floor: body.floor, floors: 3, text: '室内交上去了' } },
    isleInteriors: async () => ({ ok: true, interiors: [] }),
  }
  const ownerWords = createOwnerWords({ now })
  const cb = createCobuild({ dir, log: quiet, now, ownerWords, town: () => town, find: async () => ({ ok: true, path: 'C:/blender/blender.exe', version: [5, 2, 4] }), run,
    layerRun: async () => ({ ok: false, result: null, why: ['不用'] }), tell: async (text) => { told.push(text); return true }, isOwnerChat: (sid) => sid === OWNER })
  const ready = async () => { await cb.start({ lot: 'L-0185', idea: '一个柜台', interior: true, floor: 2 }); await cb.make({ recipe: INSIDE }); cb.observeOwner(OWNER, '交吧') }
  return { cb, told, sent, bakes, ready, release: () => release() }
}

test('「交吧」 bakes in the background, then hands in the lit floor and tells her', async () => {
  const { cb, told, sent, bakes, ready, release } = setup('ok', 'held')
  await ready()
  const sub = await cb.submit({ sid: OWNER })
  assert.match(sub.text, /交之前先在这台电脑上给第 1 版烘光照图/)
  assert.match(sub.text, /烘好自动交上岛/)
  assert.equal(cb.active().baking.words, '交吧')
  assert.match((await cb.submit({ sid: OWNER })).text, /正在烘光照图/, 'saying 交 again neither bakes nor hands in twice')
  assert.match((await cb.status()).text, /正在后台烘光照图/)
  assert.equal(sent.length, 0)
  release()
  await cb.baking()
  const a = bakes[0].args
  assert.ok(argOf(a, '--bake-glb').endsWith('floor2.glb') && argOf(a, '--out-glb').endsWith('floor2.lit.glb') && argOf(a, '--room').endsWith('room.json'))
  assert.equal(argOf(a, '--bake-secs'), String(BAKE_S))
  assert.equal(argOf(a, '--bake-threads'), String(blenderThreads()))
  assert.equal(bakes[0].timeoutMs, (BAKE_S + BAKE_GRACE_S) * 1000)
  assert.equal(sent.length, 1)
  assert.ok(Buffer.from(sent[0].glb).toString('utf8').startsWith('glTF LIT '))
  assert.equal(sent[0].name, 'floor2.glb')
  assert.equal(sent[0].ownerWords, '交吧')
  assert.equal(cb.active().baking, undefined)
  assert.equal(cb.active().submitted.iid, 'Iabc123456')
  assert.match(told.at(-1), /带着光照图交的（512 像素、140 KB，烘了 48 秒）/)
  assert.match(told.at(-1), /量好了才报价/)
})

test('a bake that does not finish hands in the unbaked floor and says why', async () => {
  for (const [mode, why] of [['late', `${BAKE_S} 秒内没烘完`], ['crash', '还没做完，停掉了']]) {
    const { cb, told, sent, ready } = setup(mode, mode)
    await ready()
    await cb.submit({ sid: OWNER })
    await cb.baking()
    assert.equal(sent.length, 1)
    assert.ok(!Buffer.from(sent[0].glb).toString('utf8').startsWith('glTF LIT'))
    assert.match(told.at(-1), /光照图没烘成/)
    assert.ok(told.at(-1).includes(why), told.at(-1))
    assert.match(told.at(-1), /交的是没烘的那一版/)
  }
})

test('stop while baking hands nothing in; no_bake hands in at once', async () => {
  const one = setup('stop')
  await one.ready()
  await one.cb.submit({ sid: OWNER })
  one.cb.stop()
  await one.cb.baking()
  assert.equal(one.sent.length, 0)
  const two = setup('now')
  await two.ready()
  const sub = await two.cb.submit({ sid: OWNER, noBake: true })
  assert.equal(two.bakes.length, 0)
  assert.match(sub.text, /量好了才报价/)
  assert.equal(two.sent.length, 1)
})

test('a restart mid-bake bakes again; after two tries hands in the unbaked floor', async () => {
  const one = setup('restart')
  await one.ready()
  const d = one.cb.active()
  d.baking = { n: d.versions.at(-1).n, at: Date.now(), words: '交吧', tries: 1 } // 像插件重启前存下的：没有在跑的
  await one.cb.tick()
  assert.equal(d.baking.tries, 2)
  await one.cb.baking()
  assert.ok(Buffer.from(one.sent[0].glb).toString('utf8').startsWith('glTF LIT '))
  const two = setup('twice')
  await two.ready()
  const d2 = two.cb.active()
  d2.baking = { n: d2.versions.at(-1).n, at: Date.now(), words: '交吧', tries: 2 }
  await two.cb.tick()
  assert.equal(two.bakes.length, 0)
  assert.equal(two.sent.length, 1)
  assert.equal(d2.baking, undefined)
  assert.match(two.told.at(-1), /试了两次都没烘完/)
})

test('the tool takes no_bake; the vendored script knows --bake-glb', async () => {
  const calls = []
  const tool = createBuildTool({ cobuild: { submit: async (a) => { calls.push(a); return { text: 'SUB', previews: [] } } } })
  assert.ok(tool.parameters.properties.no_bake && /do=submit 交室内/.test(tool.parameters.properties.no_bake.description))
  const script = readFileSync(SCRIPT_FILE, 'utf8')
  assert.ok(script.includes('"--bake-glb"') && script.includes('def bake_light(') && script.includes('def run_bake_only('))
  assert.ok(calls.length === 0)
})
