// 0.9.22 看店（协调 11-28）：/town shop 只念小镇写好的几行和要留意的；别人的店、旧小镇各说各的
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderShop } from '../lib/extras.js'
import { createTownClient, TownError } from '../lib/town-client.js'

const BOOK = { ok: true, spot: 's_a1', name: '小星的面摊', state: 'open', at: 1, lines: ['今天卖了 3 碗，收 36 鲸币', '面粉还够 2 天'],
  alerts: [{ kind: 'stopped', text: '二号店停电了', at: 1, spot: 's_b2' }], today: { sold: [] },
  shops: [{ spot: 's_a1', name: '小星的面摊', state: 'open' }, { spot: 's_b2', name: '二号店', state: 'closed' }] }

test('the shop book is read as the town wrote it: lines, alerts, the other shops', () => {
  const text = renderShop(BOOK, { name: '汐' })
  assert.equal(text, '汐的店「小星的面摊」：\n· 今天卖了 3 碗，收 36 鲸币\n· 面粉还够 2 天\n要留意：\n· 二号店停电了\n别的店：\n· 二号店（关着）：/town shop s_b2')
  assert.equal(renderShop({ ok: true, shops: [], text: '她名下还没有店' }, { name: '汐' }), '她名下还没有店')
  assert.equal(renderShop({ ok: false, code: 'PLUGIN_TOO_OLD', text: '你的插件太旧了' }), '你的插件太旧了')
  assert.doesNotMatch(renderShop({ ...BOOK, lines: Array.from({ length: 20 }, (_, i) => `第${i}行`) }), /第8行/)
})

test('the client asks the one read route, with the shop number only when given', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push(`${init.method} ${new URL(url).pathname}${new URL(url).search}`)
    if (String(url).includes('s_other')) return new Response(JSON.stringify({ ok: false, code: 'none', text: '不是她的店（刷新一下再看）' }), { status: 404 })
    return new Response(JSON.stringify(BOOK), { status: 200 })
  }
  const c = createTownClient({ code: 'fbo_testcode0001', fetchImpl })
  assert.equal((await c.shopBook()).spot, 's_a1')
  await c.shopBook('s_a1')
  await assert.rejects(() => c.shopBook('s_other'), (e) => e instanceof TownError && e.status === 404 && e.data?.code === 'none')
  assert.deepEqual(seen.map((s) => s.replace(/^GET .*\/isle\//, 'isle/')), ['isle/shop/book', 'isle/shop/book?spot=s_a1', 'isle/shop/book?spot=s_other'])
  assert.equal((await c.shopBook()).spot, 's_a1', 'a 404 on a shop number never shuts the island routes')
})
