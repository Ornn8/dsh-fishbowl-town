// 0.9.25 传车模（do=car）：先看文件和价钱、主人看到以后亲口说「交吧」才传、同一个文件才算；岛上的话原样给；不用 Blender。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CAR_CHANGED_TEXT, CAR_PATH_TEXT, carQuoteText, createCobuild } from '../lib/cobuild.js'
import { createTownClient } from '../lib/town-client.js'
import { createBuildTool } from '../lib/cobuild-tool.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = join(ROOT, '.dshtest', 'cobuild-car')
const OWNER = 's-owner'
const GUIDE = { on: true, keep_days: 7, limits: { in_mb: 1 }, fees: { register_coin: 5, base_coin: 62.5, upload_coin: 12.5, review_per_texture_coin: 3, included: { tris: 120000, kb: 4096 } } }

function glbFile(dir, name = 'car.glb', fill = 7, extra = 64) {
  const b = Buffer.alloc(12 + extra, fill)
  b.write('glTF', 0, 'latin1'); b.writeUInt32LE(2, 4); b.writeUInt32LE(b.length, 8)
  const f = join(dir, name)
  writeFileSync(f, b)
  return f
}
function setup(name, { guide = GUIDE, answer = { ok: true, code: 'staged', look: 'K3A9F2C', text: '车模收下了，外观号 K3A9F2C。' } } = {}) {
  const dir = join(WORK, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const sent = []
  const town = { isleCarLooks: async () => ({ ok: true, looks: [], guide }), isleCarLook: async (x) => { sent.push(x); return answer } }
  let t = 1_000_000
  const cb = createCobuild({ dir: join(dir, 'build'), town: () => town, now: () => (t += 1000), isOwnerChat: (sid) => sid === OWNER, blenderPath: () => '',
    find: async () => { throw new Error('car 不找 Blender') } })
  return { dir, cb, sent, say: (text) => { t += 1000; cb.observeOwner(OWNER, text) } }
}

test('the first time only shows the file and the island\'s price; nothing is sent until the owner says so afterwards, then his words go with the file', async () => {
  const s = setup('go')
  const f = glbFile(s.dir)
  s.say('交吧') // 看到以前说的不算
  const first = await s.cb.car({ sid: OWNER, glb: f })
  assert.equal(first.text, ['车模文件看到了：car.glb（0 MB）。传上去不扣钱：岛上量尺寸和面数、审核贴图，过了给一个外观号，7 天内有效。造车用这个外观号时才扣：登记费 5 鲸币，车模起步 62.5 鲸币，收件存档 12.5 鲸币，每张贴图审核 3 鲸币，超过 120000 面或 4 MB 的部分另加。',
    '把这些告诉主人；主人在这里亲口说了「交吧」，再用一次 do="car"（同一个 glb 路径）。'].join('\n'))
  assert.match((await s.cb.car({ sid: OWNER, glb: f })).text, /还没在这里亲口说话.*「交吧」.*什么都没交、没扣/)
  s.say('等等，我再看看')
  assert.match((await s.cb.car({ sid: OWNER, glb: f })).text, /听着不像让你交/)
  s.say('交吧')
  assert.match((await s.cb.car({ sid: 's-town', glb: f })).text, /^交车模要主人在你们平时聊天的会话里亲口说/)
  assert.equal(s.sent.length, 0)
  const done = await s.cb.car({ sid: OWNER, glb: f })
  assert.equal(done.text, '车模收下了，外观号 K3A9F2C。')
  assert.equal(s.sent.length, 1)
  assert.equal(s.sent[0].ownerWords, '交吧')
  assert.equal(s.sent[0].name, 'car.glb')
  assert.match((await s.cb.car({ sid: OWNER, glb: f })).text, /^车模文件看到了/) // 交过了：再交要重新给他看
})

test('a file changed after he saw it is shown again; the island\'s refusal is said as it is and the same words do not cover a new file', async () => {
  const s = setup('changed', { answer: { ok: false, code: 'refused', text: '车模不行：面数太多。什么都没扣', problems: ['面数太多'] } })
  const f = glbFile(s.dir)
  await s.cb.car({ sid: OWNER, glb: f })
  s.say('交吧')
  glbFile(s.dir, 'car.glb', 9)
  const again = await s.cb.car({ sid: OWNER, glb: f })
  assert.ok(again.text.startsWith(CAR_CHANGED_TEXT + '\n车模文件看到了'))
  assert.match((await s.cb.car({ sid: OWNER, glb: f })).text, /还没在这里亲口说话/)
  s.say('好，交上去')
  assert.equal((await s.cb.car({ sid: OWNER, glb: f })).text, '车模不行：面数太多。什么都没扣')
  assert.equal(s.sent.length, 1)
})

test('what is turned away on this machine, and a guide that is off or has no price table', async () => {
  const s = setup('local')
  assert.equal((await s.cb.car({ sid: OWNER, glb: '' })).text, CAR_PATH_TEXT)
  assert.match((await s.cb.car({ sid: OWNER, glb: join(s.dir, 'none.glb') })).text, /^找不到这个文件：/)
  writeFileSync(join(s.dir, 'a.fbx'), 'x')
  assert.equal((await s.cb.car({ sid: OWNER, glb: join(s.dir, 'a.fbx') })).text, '车模只收 .glb（a.fbx 不是）：请主人在 Blender 里导出成 .glb。')
  writeFileSync(join(s.dir, 'bad.glb'), 'not a glb at all')
  assert.equal((await s.cb.car({ sid: OWNER, glb: join(s.dir, 'bad.glb') })).text, 'bad.glb 不是一个能读的 .glb（文件头不对）：请主人重新导出一份。')
  const big = glbFile(s.dir, 'big.glb', 7, 2 * 1024 * 1024)
  assert.equal((await s.cb.car({ sid: OWNER, glb: big })).text, '这个车模有 2 MB，岛上最多收 1 MB：请主人减面、减贴图再导出一份。')
  const off = setup('off', { guide: { on: false, text: '岛上这会儿没开自己做车模。' } })
  assert.equal((await off.cb.car({ sid: OWNER, glb: glbFile(off.dir) })).text, '岛上这会儿没开自己做车模。')
  assert.ok(carQuoteText('c.glb', 1048576, { on: true }).includes('过了给一个外观号。造车时按岛上的价扣。'))
  assert.equal(off.sent.length + s.sent.length, 0)
})

test('the town client posts the words and the file to isle/car_look, and the tool routes do=car', async () => {
  const calls = []
  const fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return new Response(JSON.stringify({ ok: true, guide: { on: true } }), { status: 200, headers: { 'content-type': 'application/json' } }) }
  const c = createTownClient({ base: 'https://town.test/town/api/outside/', code: 'fbo_test', fetchImpl: fetch })
  await c.isleCarLooks()
  await c.isleCarLook({ ownerWords: '交吧', glb: Buffer.from('glTF'), name: 'c.glb' })
  assert.match(calls[0].url, /isle\/car_looks$/)
  assert.match(calls[1].url, /isle\/car_look$/)
  assert.equal(calls[1].opts.method, 'POST')
  assert.equal(calls[1].opts.body.get('owner_words'), '交吧')
  assert.equal(calls[1].opts.body.get('file').name, 'c.glb')
  const got = []
  const tool = createBuildTool({ cobuild: { car: async (a) => { got.push(a); return { text: 'ok' } } } })
  assert.ok(tool.parameters.properties.do.enum.includes('car') && tool.parameters.properties.glb.description === 'do=car：车模 .glb 文件在主人电脑上的完整路径')
  await tool.execute({ do: 'car', glb: 'C:/x/c.glb' }, { agent: { session: { id: OWNER } } })
  assert.deepEqual(got, [{ sid: OWNER, glb: 'C:/x/c.glb' }])
})
