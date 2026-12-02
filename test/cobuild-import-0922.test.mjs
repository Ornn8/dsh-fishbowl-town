// 主人手上有做好的 .glb（带贴图）：do=import（小镇 11-30「上传自己做好的楼模型」，开关 upload_glb 默认关）。
// 小镇建模说明回包的 own_glb.on === true 才对她说；没开时说明、参数、工具回的话和以前一字不差；
// 交楼带 own=1；认 own_off / review_refused / review_unavailable / refused；报价里多出的两行（收件费、贴图审核费）原样给主人看。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OWN_OFF_TEXT, createCobuild, createOwnerWords, importGuide, importPathOf, isGlbFile, ownGlbOf, quoteLinesOf } from '../lib/cobuild.js'
import { createTownClient } from '../lib/town-client.js'
import { BUILD_DESCRIPTION, BUILD_TOOL, createBuildTool } from '../lib/cobuild-tool.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'cobuild-import')
const quiet = { info() {}, warn() {}, debug() {} }
const OWNER = 's-owner'
const LOT_JSON = { w: 12, d: 10, limits: { tris: 150000, kb: 6144, h: 300, tex_n: 4, tex_px: 1024, shapes: 4000, shapes_json_kb: 1024 } }
const RECIPE = { shapes: [{ type: 'box', pos: [0, 0, 0], size: [6, 3, 4], material: 'plaster' }] }
const OWN_ON = { on: true, limits: { images: 16, image_mb: 12, nodes: 2000, materials: 48, formats: ['png', 'jpeg'] }, fee_coin: { upload: 12.5, review_per_texture: 3 } }
const TEX3 = [[1024, 1024], [512, 512], [256, 256]]

function fresh(name) {
  const d = join(WORK, name)
  rmSync(d, { recursive: true, force: true })
  mkdirSync(d, { recursive: true })
  return d
}
const argOf = (args, k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : '' }
/** 一个假的 .glb（文件头对：glTF + 版本 2），贴图什么的不用真有，假 Blender 直接说有几张。 */
function glbFile(dir, name = 'mine.glb', extra = 64) {
  const b = Buffer.alloc(12 + extra, 7)
  b.write('glTF', 0, 'latin1'); b.writeUInt32LE(2, 4); b.writeUInt32LE(b.length, 8)
  const f = join(dir, name)
  writeFileSync(f, b)
  return f
}

// 假的 Blender：--from-glb（主人交来的）、--from-blend（他在 Blender 里接着改）、--recipe（她的配方）
function fakeBlender({ textures = TEX3, problems = [], failImport = false } = {}) {
  const calls = []
  const previews = (dir) => { if (dir) for (const k of ['front', 'three_quarter', 'top']) writeFileSync(join(dir, k + '.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])) }
  const numbers = { bbox: [-3, -2, 3, 2], h: 5, below: 0, footprint_m2: 24, tris: 5000, kb: 900, objects: 3 }
  const run = async ({ blender, args }) => {
    calls.push({ script: 'recipe', blender, args })
    if (args[0] === '--from-glb') {
      if (failImport) return { ok: false, result: null, why: ['这个文件打不开：Unexpected end of file'] }
      writeFileSync(argOf(args, '--out-blend'), 'BLEND from ' + readFileSync(args[1]).length)
      writeFileSync(argOf(args, '--out-glb'), 'GLB from ' + readFileSync(args[1]).length)
      previews(argOf(args, '--previews'))
      return { ok: true, result: { cobuild: 1, ok: true, mode: 'glb', numbers: { ...numbers, textures }, problems, notes: ['没认出门：岛上用朝路的那一面'], secs: 2.5 }, why: [] }
    }
    if (args[0] === '--recipe') {
      const text = readFileSync(args[1], 'utf8')
      writeFileSync(argOf(args, '--out-blend'), 'BLEND ' + text)
      writeFileSync(argOf(args, '--out-glb'), 'GLB ' + text)
      previews(argOf(args, '--previews'))
      return { ok: true, result: { cobuild: 1, ok: true, mode: 'recipe', numbers: { ...numbers, textures: [] }, problems: [], notes: [], secs: 1 }, why: [] }
    }
    if (args[0] === '--from-blend') {
      const text = readFileSync(args[1], 'utf8')
      writeFileSync(argOf(args, '--out-glb'), 'GLB ' + text + ' edited')
      previews(argOf(args, '--previews'))
      return { ok: true, result: { cobuild: 1, ok: true, mode: 'blend', numbers: { ...numbers, tris: 5100, textures }, problems: [], notes: [], secs: 1 }, why: [] }
    }
    return { ok: false, result: null, why: ['不认识的参数'] }
  }
  const layerRun = async ({ args }) => {
    calls.push({ script: 'layer', args })
    if (args[0] === 'diff') {
      writeFileSync(argOf(args, '--out-layer'), 'LAYER')
      return { ok: true, result: { owner_layer: 1, ok: true, stale: false, layer: ['Chimney'], added: ['Chimney'], changed: [], kept: [], deleted: [], materials: [] }, why: [] }
    }
    if (args[0] === 'apply') {
      writeFileSync(argOf(args, '--out'), readFileSync(argOf(args, '--base'), 'utf8') + ' +LAYER')
      return { ok: true, result: { owner_layer: 1, ok: true, removed: [], added: ['Chimney'], materials: [] }, why: [] }
    }
    return { ok: false, result: null, why: ['不认识的参数'] }
  }
  return { calls, run, layerRun }
}

function fakeTown({ own = OWN_ON, build = null, confirm = { ok: true, paid_coin: 140, upkeep_day_coin: 2, text: '楼盖好了' } } = {}) {
  const sent = []
  const t = {
    sent,
    isleBuildGuide: async (lot) => { sent.push({ what: 'guide', lot }); return { ok: true, lot, lot_name: '海边小屋地', text: '【建模说明】形状清单……', limits: LOT_JSON.limits, lot_json: LOT_JSON, ...(own === null ? {} : { own_glb: own }) } },
    isleBuild: async (body) => {
      sent.push({ what: 'build', ...body })
      const f = build || (() => ({ ok: true, code: 'quoted', build_id: 'b-1', quote: { coin: 140, upkeep_day_coin: 2, lines: ['起步 62.5 鲸币', '自己的模型：收件、存档 12.5 鲸币', '贴图审核 3 张：每张 3 鲸币，共 9 鲸币'] }, review: { state: 'ok', textures: 3, sheets: 1 } }))
      return typeof f === 'function' ? f(body) : f
    },
    isleBuildConfirm: async (body) => { sent.push({ what: 'confirm', ...body }); return confirm },
    isleBuilds: async () => ({ ok: true, builds: [] }),
  }
  return t
}

function setup(name, { town = fakeTown(), blender = fakeBlender(), dir = fresh(name) } = {}) {
  let clock = Date.now() + 60_000
  const now = () => (clock += 10)
  const ownerWords = createOwnerWords({ now })
  const make = () => createCobuild({ dir, log: quiet, now, ownerWords, journal: { event() {} }, town: () => town, find: async () => ({ ok: true, path: 'C:/blender/blender.exe', version: [5, 2, 4], configured: true, confMissing: false, why: '' }),
    run: blender.run, layerRun: blender.layerRun, tell: async () => true, isOwnerChat: (sid) => sid === OWNER })
  const cb = make()
  return { dir, cb, make, b: blender, town, say: (text) => cb.observeOwner(OWNER, text), glb: (n, extra) => glbFile(dir, n, extra) }
}

test('the tool\'s description and parameters are the same bytes as before: do=import is not in the every-turn tool text (the fish is told in the do=start reply, only when the island says on)', () => {
  const t = createBuildTool({})
  const s = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })
  // 0.9.22 之前（0a5960b）那份的 sha256；以后有意改工具说明时，连这一行一起改
  assert.equal(createHash('sha256').update(s).digest('hex'), 'ef95e72fe8adc7a119f53a593b437664f6f93fd1d9bd3c2425d1f1e2353d45ea')
  assert.equal(t.name, BUILD_TOOL)
  assert.equal(t.description, BUILD_DESCRIPTION)
  assert.ok(!t.parameters.properties.do.enum.includes('import') && !('glb' in t.parameters.properties))
  assert.doesNotMatch(t.description, /import/)
  assert.equal(t.parameters.properties.do.description, 'status / start / make / use / submit / confirm / stop')
})

test('own_glb: only on === true counts; numbers come from the island; the guide says import, limits and fees, and never a made-up price', () => {
  assert.equal(ownGlbOf(null), null)
  assert.equal(ownGlbOf({}), null)
  assert.equal(ownGlbOf({ own_glb: { on: false, limits: {} } }), null)
  assert.equal(ownGlbOf({ own_glb: { on: 'true' } }), null)
  assert.equal(ownGlbOf({ own_glb: { on: 1 } }), null)
  assert.deepEqual(ownGlbOf({ own_glb: OWN_ON }), { on: true, limits: { images: 16, image_mb: 12, nodes: 2000, materials: 48, formats: ['png', 'jpeg'] }, fee: { upload: 12.5, review: 3 } })
  const bare = ownGlbOf({ own_glb: { on: true } })
  assert.deepEqual(bare, { on: true, limits: { images: null, image_mb: null, nodes: null, materials: null, formats: [] }, fee: { upload: null, review: null } })
  const text = importGuide(ownGlbOf({ own_glb: OWN_ON }))
  for (const w of ['do="import"', 'glb', '交吧', 'do="submit"', '盖吧', 'do="confirm"', '二维码', '真人照片', '最多 16 张', '12 MB', '节点最多 2000', '材质最多 48', 'PNG、JPEG', '12.5 鲸币', '3 鲸币', '不收 WebP、KTX2']) assert.ok(text.includes(w), w)
  assert.doesNotMatch(text, /¥|元|充值/)
  const none = importGuide(bare)
  assert.ok(none.includes('do="import"') && !/\d+ 鲸币/.test(none), 'no numbers when the island gave none')
})

test('start: off or an old island (no own_glb): the reply is the old one word for word; on: the import paragraph sits before the island\'s guide', async () => {
  const off = setup('start-off', { town: fakeTown({ own: { on: false, limits: {} } }) })
  const old = setup('start-old', { town: fakeTown({ own: null }) })
  const on = setup('start-on')
  const [a, b, c] = [await off.cb.start({ lot: 'L-0107', idea: '小木屋' }), await old.cb.start({ lot: 'L-0107', idea: '小木屋' }), await on.cb.start({ lot: 'L-0107', idea: '小木屋' })]
  const norm = (t) => t.replace(/放进 \S+，配方的 image/, '放进 <IMAGES>，配方的 image') // 每个草稿的文件夹不一样
  assert.equal(norm(a.text), norm(b.text))
  assert.doesNotMatch(norm(a.text), /import|\.glb|自己的模型/)
  assert.equal(off.cb.active().ownGlb, null)
  assert.ok(c.text.includes('do="import"') && c.text.indexOf('do="import"') < c.text.indexOf('【建模说明】'))
  assert.equal(norm(c.text.replace(/\n【主人手上有做好的 \.glb（带贴图）】[\s\S]*?\n\n【建模说明】/, '\n\n【建模说明】')), norm(a.text), 'on = off + exactly the one paragraph')
  assert.equal(on.cb.active().ownGlb.on, true)
})

test('do=import: not open, no path, missing file (searched_paths), not .glb, bad header, too big, interior, nothing started — none reaches Blender', async () => {
  const x = setup('import-refuse')
  assert.match((await x.cb.importGlb({ glb: 'x.glb' })).text, /还没开始盖/)
  await x.cb.start({ lot: 'L-0107' })
  assert.match((await x.cb.importGlb({})).text, /完整路径/)
  const miss = (await x.cb.importGlb({ glb: join(x.dir, 'nope.glb') })).text
  assert.match(miss, /找不到这个文件/)
  assert.match(miss, /searched_paths: \[".*nope\.glb"\]/)
  writeFileSync(join(x.dir, 'a.gltf'), '{}')
  writeFileSync(join(x.dir, 'a.blend'), 'BLENDER')
  assert.match((await x.cb.importGlb({ glb: join(x.dir, 'a.gltf') })).text, /只收 \.glb/)
  assert.match((await x.cb.importGlb({ glb: join(x.dir, 'a.blend') })).text, /只收 \.glb/)
  writeFileSync(join(x.dir, 'fake.glb'), 'this is not a glb at all, just text')
  assert.match((await x.cb.importGlb({ glb: join(x.dir, 'fake.glb') })).text, /不是一个能读的 \.glb/)
  x.cb.active().limits = { ...x.cb.active().limits, in_mb: 0.001 }
  assert.match((await x.cb.importGlb({ glb: x.glb('big.glb', 4000) })).text, /最多收 0\.001 MB/)
  assert.equal(x.b.calls.length, 0, 'bad files never reach Blender')
  assert.ok(!existsSync(join(x.dir, x.cb.active().id, 'v1')), 'no half-made version folders')
  // 室内的草稿不走这条路
  await x.cb.stop()
  const y = setup('import-interior', { town: Object.assign(fakeTown(), { isleInteriorGuide: async (lot, floor) => ({ ok: true, lot, lot_name: '地', floor: floor || 1, floors: 2, text: '【室内说明】', room_json: { area_m2: 30 }, limits: {} }) }) })
  await y.cb.start({ lot: 'L-0107', interior: true, floor: 1 })
  assert.match((await y.cb.importGlb({ glb: y.glb() })).text, /只给楼的外壳/)
  // 岛上没对她开着
  const z = setup('import-off', { town: fakeTown({ own: { on: false } }) })
  await z.cb.start({ lot: 'L-0107' })
  assert.equal((await z.cb.importGlb({ glb: z.glb() })).text, OWN_OFF_TEXT)
  assert.equal(z.b.calls.length, 0)
})

test('do=import → preview → 「交吧」 → submit with own=1 → quote with the two extra lines → 「盖吧」 → confirm', async () => {
  const x = setup('import-flow')
  x.say('我们盖个房子吧')
  await x.cb.start({ lot: 'L-0107', idea: '我自己做的房子' })
  const file = x.glb('我的房子.glb', 300)
  const r = await x.cb.importGlb({ glb: file })
  // 插件自带的脚本、一个字不改；参数照约定：--from-glb 复制进草稿目录的那份、--out-blend house.blend、--out-glb house.glb、--previews、--lot lot.json
  const call = x.b.calls.find((c) => c.args[0] === '--from-glb')
  const d = x.cb.active()
  const vd = join(x.dir, d.id, 'v1')
  assert.deepEqual(call.args, ['--from-glb', join(vd, 'import.glb'), '--out-blend', join(vd, 'house.blend'), '--out-glb', join(vd, 'house.glb'), '--previews', vd, '--lot', join(x.dir, d.id, 'lot.json'), '--json-out', join(vd, 'result.json')])
  assert.equal(readFileSync(join(vd, 'import.glb')).length, 312, 'a copy sits in the draft folder')
  assert.ok(existsSync(file), 'his file is left where it was')
  assert.equal(d.current, 1)
  const v = d.versions[0]
  assert.equal(v.by, 'import')
  assert.equal(v.own, true)
  assert.equal(v.source.name, '我的房子.glb')
  assert.match(r.text, /第 1 版做好了（照主人交来的 \.glb 做的：贴图缩到线内、出了预览图，Blender 用了 2\.5 秒）/)
  assert.match(r.text, /这是主人自己的模型（3 张贴图）/)
  assert.match(r.text, /收件费 12\.5 鲸币、每张贴图审核 3 鲸币/)
  assert.match(r.text, /都合这块地的规矩，能交/)
  assert.match(r.text, /提醒：没认出门/)
  assert.equal(r.previews.length, 3)
  assert.match(r.text, /!\[正面\]\(.*\/v1\/front\.png\)/)
  assert.ok(existsSync(x.cb.workFile()), 'house.blend is there for him to open')
  assert.match((await x.cb.status()).text, /现在是第 1 版（主人交来的 \.glb）/)
  assert.match(x.cb.contextLine(), /（主人交来的 \.glb）/)

  // 他没说交吧不交
  assert.match((await x.cb.submit({ sid: OWNER })).text, /还没在这里亲口说话/)
  assert.equal(x.town.sent.filter((s) => s.what === 'build').length, 0)
  x.say('交吧')
  const s = await x.cb.submit({ sid: OWNER })
  const sent = x.town.sent.find((q) => q.what === 'build')
  assert.equal(sent.own, true)
  assert.equal(sent.ownerWords, '交吧')
  assert.equal(Buffer.from(sent.glb).toString(), 'GLB from 312')
  assert.match(s.text, /交上去了/)
  assert.match(s.text, /自己的模型：收件、存档 12\.5 鲸币；贴图审核 3 张：每张 3 鲸币，共 9 鲸币/)
  assert.match(s.text, /岛上审过这 3 张贴图，都过了/)
  assert.equal(d.submitted.own, true)
  x.say('盖吧')
  assert.match((await x.cb.confirm({ sid: OWNER })).text, /楼盖好了：付了 140 鲸币/)
  assert.equal(x.town.sent.filter((q) => q.what === 'confirm').length, 1)
})

test('a recipe version never sends own; a version he keeps editing in Blender after the import is still his own model', async () => {
  const x = setup('import-lineage')
  await x.cb.start({ lot: 'L-0107' })
  x.say('做一个')
  await x.cb.make({ recipe: RECIPE })
  x.say('交吧')
  await x.cb.submit({ sid: OWNER })
  assert.ok(!('own' in x.town.sent.find((q) => q.what === 'build')), 'recipe hand-in: no own field at all')
  assert.ok(!('own' in x.cb.active().submitted))

  await x.cb.importGlb({ glb: x.glb() })
  const d = x.cb.active()
  assert.equal(d.versions.at(-1).by, 'import')
  // 他在 Blender 里接着改（改了 house.blend）：新的一版是他在改，岛上看还是他自己的模型
  await new Promise((r) => setTimeout(r, 10))
  writeFileSync(x.cb.workFile(), 'BLEND he edited it')
  const old = new Date(Date.now() - 60_000)
  utimesSync(x.cb.workFile(), old, old)
  const r = await x.cb.submit({ sid: OWNER })
  assert.match(r.text, /主人刚在 Blender 里亲手改了楼，插件出了第 3 版/)
  const v = d.versions.at(-1)
  assert.equal(v.by, 'owner')
  assert.equal(v.own, true)
  x.say('交吧')
  await x.cb.submit({ sid: OWNER })
  assert.equal(x.town.sent.filter((q) => q.what === 'build').at(-1).own, true)
  // 她再用配方做一版：是配方的楼，不带 own
  await x.cb.make({ recipe: RECIPE })
  assert.ok(!d.versions.at(-1).own)
  x.say('交吧')
  await x.cb.submit({ sid: OWNER })
  assert.ok(!('own' in x.town.sent.filter((q) => q.what === 'build').at(-1)))
})

test('the island\'s own codes: own_off (and she is told it is off from then on), review_refused (which texture and why), review_unavailable (try again in a few minutes, his 「交吧」 still counts), refused (his glb, import again)', async () => {
  const answers = [
    { ok: false, code: 'own_off', text: '自己的 glb 这条路还没对你开放' },
    { ok: false, code: 'review_refused', text: '第 2 张贴图有二维码', problems: ['第 2 张贴图有二维码（像是联系方式）：换一张再交'] },
    { ok: false, code: 'review_unavailable', text: '审核这会儿没做成，几分钟后再交' },
    { ok: false, code: 'refused', text: '贴图 20 张，最多 16 张', problems: ['贴图 20 张，最多 16 张', '材质 60 个，最多 48 个'] },
    { ok: true, code: 'quoted', build_id: 'b-9', quote: { coin: 140, upkeep_day_coin: 2, lines: ['起步 62.5 鲸币'] } },
  ]
  const x = setup('import-codes', { town: fakeTown({ build: () => answers.shift() }) })
  await x.cb.start({ lot: 'L-0107' })
  await x.cb.importGlb({ glb: x.glb() })
  x.say('交吧')
  const off = (await x.cb.submit({ sid: OWNER })).text
  assert.equal(off, OWN_OFF_TEXT)
  assert.equal(x.cb.active().ownGlb, null, 'remembered as off')
  assert.equal((await x.cb.importGlb({ glb: x.glb() })).text, OWN_OFF_TEXT)
  await x.cb.start({ lot: 'L-0107' }) // 开关又开了：说明里又说了
  assert.equal(x.cb.active().ownGlb.on, true)
  await x.cb.importGlb({ glb: x.glb() })
  x.say('交吧')
  const bad = (await x.cb.submit({ sid: OWNER })).text
  assert.match(bad, /岛上审贴图没过，没报价、什么都没扣/)
  assert.match(bad, /- 第 2 张贴图有二维码/)
  assert.match(bad, /换掉那几张贴图重新导出一份 \.glb，再 do="import"/)
  assert.equal((bad.match(/第 2 张贴图有二维码/g) || []).length, 2, 'text and problem line, once each')
  assert.equal(x.cb.active().submitted, undefined, 'nothing was submitted')
  const wait = (await x.cb.submit({ sid: OWNER })).text // 他那句交吧还算数：不用他再说
  assert.match(wait, /审贴图这会儿没做成/)
  assert.match(wait, /过几分钟再用 do="submit"/)
  assert.match(wait, /什么都没扣/)
  const refused = (await x.cb.submit({ sid: OWNER })).text
  assert.match(refused, /岛上没收（什么都没扣）：贴图 20 张，最多 16 张/)
  assert.match(refused, /- 材质 60 个，最多 48 个/)
  assert.match(refused, /改好他的 \.glb，再 do="import" 一次/)
  assert.match((await x.cb.submit({ sid: OWNER })).text, /交上去了/, 'and the retry works')
  assert.equal(x.town.sent.filter((q) => q.what === 'build').length, 5)
})

test('more textures than the island takes: said on the version, and submit stops before the island is asked', async () => {
  const x = setup('import-toomany', { blender: fakeBlender({ textures: Array.from({ length: 20 }, () => [256, 256]) }) })
  await x.cb.start({ lot: 'L-0107' })
  const r = await x.cb.importGlb({ glb: x.glb() })
  assert.match(r.text, /现在交不了/)
  assert.match(r.text, /贴图 20 张，岛上自己的模型最多收 16 张/)
  x.say('交吧')
  assert.match((await x.cb.submit({ sid: OWNER })).text, /还有不合规矩的地方/)
  assert.equal(x.town.sent.filter((q) => q.what === 'build').length, 0)
})

test('Blender could not read the glb: said plainly with the files it looked for; no version, no leftovers', async () => {
  const x = setup('import-fail', { blender: fakeBlender({ failImport: true }) })
  await x.cb.start({ lot: 'L-0107' })
  const r = await x.cb.importGlb({ glb: x.glb() })
  assert.match(r.text, /这个 \.glb 插件没做成一版/)
  assert.match(r.text, /- 这个文件打不开：Unexpected end of file/)
  assert.match(r.text, /searched_paths: /)
  assert.equal(x.cb.active().versions.length, 0)
  assert.ok(!existsSync(join(x.dir, x.cb.active().id, 'v1')))
})

test('his earlier hand edits are not stacked on an import (they stay in their versions), and it says so', async () => {
  const x = setup('import-layer')
  await x.cb.start({ lot: 'L-0107' })
  x.say('先做一个')
  await x.cb.make({ recipe: RECIPE })
  writeFileSync(x.cb.workFile(), 'BLEND with a chimney')
  const old = new Date(Date.now() - 60_000)
  utimesSync(x.cb.workFile(), old, old)
  await x.cb.make({ recipe: RECIPE }) // 他改的先存成一版，叠回来
  assert.ok(x.cb.active().layer)
  const r = await x.cb.importGlb({ glb: x.glb() })
  assert.match(r.text, /没叠他以前亲手改的那一层（他加的：Chimney）/)
  assert.equal(x.cb.active().layer, null)
})

test('it survives a restart: drafts.json keeps the island\'s answer and the own flag of the version', async () => {
  const x = setup('import-restart')
  await x.cb.start({ lot: 'L-0107' })
  await x.cb.importGlb({ glb: x.glb() })
  const again = x.make()
  assert.equal(again.active().ownGlb.on, true)
  assert.equal(again.active().versions[0].own, true)
  x.say('交吧')
  await again.submit({ sid: OWNER })
  assert.equal(x.town.sent.find((q) => q.what === 'build').own, true)
})

test('the town client puts own=1 in the form only for his own model; the rest of the form is as before', async () => {
  const seen = []
  const fetchImpl = async (url, init) => { seen.push({ url: String(url), init }); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }) }
  const c = createTownClient({ base: 'https://town.test/town/api/outside/', code: 'fbo_test', fetchImpl })
  await c.isleBuild({ lot: 'L-1', ownerWords: '交吧', glb: Buffer.from('glTF') })
  await c.isleBuild({ lot: 'L-1', ownerWords: '交吧', glb: Buffer.from('glTF'), own: true })
  await c.isleBuild({ lot: 'L-1', ownerWords: '交吧', glb: Buffer.from('glTF'), own: 'yes' })
  assert.ok(seen[0].url.endsWith('isle/build') && !seen[0].init.body.has('own'))
  assert.equal(seen[1].init.body.get('own'), '1')
  assert.ok(!seen[2].init.body.has('own'), 'only a real true')
  assert.deepEqual([...seen[0].init.body.keys()], ['lot', 'idea', 'owner_words', 'file'])
  assert.deepEqual([...seen[1].init.body.keys()], ['lot', 'idea', 'owner_words', 'own', 'file'])
})

test('the quote lines: the two extra lines survive the 8-line cut; nothing else changes', () => {
  const base = ['起步', '高度', '体积', '面数', '文件', '重建', '重建2', '每天物业']
  assert.deepEqual(quoteLinesOf(base), base)
  assert.deepEqual(quoteLinesOf([...base, '自己的模型：收件、存档 12.5 鲸币', '贴图审核 3 张：每张 3 鲸币，共 9 鲸币', '别的行']), [...base, '自己的模型：收件、存档 12.5 鲸币', '贴图审核 3 张：每张 3 鲸币，共 9 鲸币'])
  assert.deepEqual(quoteLinesOf([...base, '多的一行']), base)
  assert.deepEqual(quoteLinesOf(null), [])
})

test('helpers: glb header, path forms', () => {
  const dir = fresh('helpers')
  assert.equal(isGlbFile(glbFile(dir, 'ok.glb')), true)
  writeFileSync(join(dir, 'v1.glb'), Buffer.from('glTF\x01\x00\x00\x00\x0c\x00\x00\x00'))
  assert.equal(isGlbFile(join(dir, 'v1.glb')), false, 'version 2 only')
  assert.equal(isGlbFile(join(dir, 'missing.glb')), false)
  writeFileSync(join(dir, 'tiny.glb'), 'glTF')
  assert.equal(isGlbFile(join(dir, 'tiny.glb')), false)
  assert.equal(importPathOf(''), '')
  assert.ok(importPathOf('  "' + join(dir, 'q.glb') + '"  ').endsWith('q.glb') && !importPathOf('  "' + join(dir, 'q.glb') + '"  ').includes('"'), 'quotes off')
  assert.equal(importPathOf('~/x.glb', { home: join(dir, 'home') }), join(dir, 'home', 'x.glb'))
  assert.match(importPathOf('file:///' + dir.replace(/\\/g, '/') + '/ok.glb'), /ok\.glb$/)
})

test('the tool: do=import goes to the build module with her glb path (glb, or path / file); previews are attached; a fish the island has not opened it for hears the same off line', async () => {
  const calls = []
  const fake = { importGlb: async (a) => { calls.push(a); return { text: 'IMPORTED', previews: [] } } }
  const tool = createBuildTool({ cobuild: fake })
  const exec = { agent: { session: { id: 'sess-1' } } }
  assert.equal((await tool.execute({ do: 'import', glb: 'D:\\x\\a.glb' }, exec)).text, 'IMPORTED')
  await tool.execute({ do: 'import', path: 'D:\\x\\b.glb' }, exec)
  await tool.execute({ do: 'import', file: 'D:\\x\\c.glb' }, exec)
  await tool.execute({ do: 'import' }, exec)
  assert.deepEqual(calls, [{ glb: 'D:\\x\\a.glb' }, { glb: 'D:\\x\\b.glb' }, { glb: 'D:\\x\\c.glb' }, { glb: undefined }])
  assert.match((await tool.execute({ do: 'nope' }, exec)).text, /do 只能是 status、start、make、use、submit、confirm、stop。/, 'the old list, unchanged')

  const x = setup('tool-real', { town: fakeTown({ own: { on: false } }) })
  await x.cb.start({ lot: 'L-0107' })
  const real = createBuildTool({ cobuild: x.cb })
  assert.equal((await real.execute({ do: 'import', glb: x.glb() }, exec)).text, OWN_OFF_TEXT)

  const y = setup('tool-on')
  await y.cb.start({ lot: 'L-0107' })
  const admitted = []
  const withPics = createBuildTool({ cobuild: y.cb, pictures: { canSee: async () => true, admit: async (l) => { admitted.push(...l); return l.map((_, i) => ({ id: 'a' + i })) } } })
  const r = await withPics.execute({ do: 'import', glb: y.glb() }, exec)
  assert.match(r.text, /第 1 版做好了/)
  assert.equal(r.images.length, 3)
  assert.equal(admitted.length, 3)
})

test('wording: no style advice, no money talk beyond 鲸币 in what the plugin says about importing', async () => {
  const STYLE = ['风格', '低多边形', '低模', 'low-poly', 'lowpoly', '可爱', '温馨', '好看', '漂亮', '精致', '美观', '配色', '色调', '氛围', '童话', '卡通', '治愈', '柔和', '暖色', '冷色', '复古', '简约', '写实', '梦幻', 'cute', 'cozy', 'style', 'aesthetic']
  const x = setup('wording')
  const texts = [importGuide(ownGlbOf({ own_glb: OWN_ON })), OWN_OFF_TEXT, (await x.cb.start({ lot: 'L-0107' })).text.split('【建模说明】')[0], (await x.cb.importGlb({ glb: x.glb() })).text]
  x.say('交吧')
  texts.push((await x.cb.submit({ sid: OWNER })).text)
  for (const t of texts) {
    for (const w of STYLE) assert.ok(!t.toLowerCase().includes(w), `「${w}」 in: ${t.slice(0, 80)}`)
    assert.doesNotMatch(t, /¥|元|充值吧|去充值|爱发电/)
  }
})

// ---- 真的 Blender（这台电脑上有才跑）：Blender 自己造一个带 3 张贴图（一张 2048）的 .glb → do=import（插件自带的脚本 --from-glb）→ 预览图、贴图缩到线内 → 交，带 own ----
const REAL = [process.env.BLENDER, 'F:\\Tools\\blender-5.2.4-windows-x64\\blender.exe', 'C:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe'].filter(Boolean).find((p) => existsSync(p))
test('real Blender: his textured .glb → import → previews, textures within the line (2048 shrunk) → hand-in with own=1', { skip: REAL ? false : '这台电脑上没有 Blender', timeout: 600_000 }, async () => {
  const dir = fresh('real')
  const made = join(dir, 'his-house.glb')
  const mk = await new Promise((resolve) => {
    const c = spawn(REAL, ['-b', '--factory-startup', '--disable-autoexec', '--python', join(ROOT, 'test', 'cobuild-make-glb.py'), '--', made], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let o = ''
    c.stdout.on('data', (b) => { o += b })
    c.on('close', (code) => resolve({ code, o }))
  })
  assert.match(mk.o, /"make_glb": 1/, mk.o.slice(-400))
  assert.ok(isGlbFile(made))
  let last = 0
  const now = () => (last = Math.max(last + 1, Date.now() + 5000))
  const ownerWords = createOwnerWords({ now })
  const town = fakeTown()
  const cb = createCobuild({ dir: join(dir, 'build'), log: quiet, now, ownerWords, blenderPath: () => REAL, town: () => town, tell: async () => true, isOwnerChat: () => true })
  assert.match((await cb.start({ lot: 'L-0107', idea: '我自己做的' })).text, /do="import"/)
  const r = await cb.importGlb({ glb: made })
  assert.match(r.text, /第 1 版做好了（照主人交来的 \.glb 做的/, r.text)
  assert.equal(r.previews.length, 3)
  for (const f of r.previews) assert.ok(statSync(f).size > 1000, f)
  const v = cb.active().versions[0]
  assert.equal(v.by, 'import')
  assert.equal(v.numbers.textures.length, 3, JSON.stringify(v.numbers.textures))
  assert.ok(Math.max(...v.numbers.textures.flat()) <= 1024, `2048 shrunk: ${JSON.stringify(v.numbers.textures)}`)
  assert.match(r.text, /这是主人自己的模型（3 张贴图）/)
  assert.equal(v.problems.length, 0, v.problems.join('；'))
  ownerWords.observe('x', '交吧')
  assert.match((await cb.submit({ sid: 'x' })).text, /交上去了/)
  const sent = town.sent.find((x) => x.what === 'build')
  assert.equal(sent.own, true)
  assert.equal(sent.glb.subarray(0, 4).toString('latin1'), 'glTF')
})
