// 12-16 K2-5 (#346)：DSH 插件的私信渲染（extras.renderPhone + client.R.phone）一律按北京时间显示时间，隔 >= 1 小时标「隔了N小时 / 隔了N天」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPhone } from '../lib/extras.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function loadClient() {
  const flat = (xs) => xs.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: flat(children) }),
    useState: (i) => [typeof i === 'function' ? i() : i, () => {}],
    useEffect: () => {},
    useRef: (i) => ({ current: i }),
    useCallback: (f) => f,
  }
  let def
  const window = { __ModuleLoader__: { load: (d) => { def = d } } }
  new Function('window', readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8'))(window)
  return def.factory((name) => { assert.equal(name, 'react'); return React })
}
const text = (n) => (n === null || n === undefined || n === false ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : [...(n.children || [])].map(text).join(''))
const render = (nodes) => ({ type: 'root', props: {}, children: [nodes].flat(Infinity).filter(Boolean) })

// 2026-12-15 16:30:00 UTC == 2026-12-16 00:30 北京时间 (UTC+8)
const T0 = Date.UTC(2026, 11, 15, 16, 30, 0) / 1000

const SAMPLE = {
  threads: [{
    thread_id: 'th_1',
    with: [{ name: '阿鲸' }],
    unread: 1,
    messages: [
      { name: '阿鲸', text: '睡了吗', ts: T0 },
      { name: '小圆子', text: '还没呢', ts: T0 + 40 * 60 },                      // +40m -> 12-16 01:10 (<1h)
      { name: '阿鲸', text: '早点休息呀', ts: T0 + 40 * 60 + 3 * 3600 },        // +3h  -> 12-16 04:10 (隔了3小时)
      { name: '阿鲸', text: '这两天天气真好', ts: T0 + 40 * 60 + 53 * 3600 },   // +50h -> 12-18 06:10 (隔了2天)
    ],
  }],
}

test('renderPhone (extras.js) shows Beijing time (UTC+8) and >=1h gap markers', () => {
  const out = renderPhone(SAMPLE, { name: '小圆子' })
  assert.match(out, /12-16 00:30 阿鲸：睡了吗/)
  assert.match(out, /12-16 01:10 小圆子：还没呢/)
  assert.doesNotMatch(out, /01:10（隔了/)
  assert.match(out, /12-16 04:10（隔了3小时）阿鲸：早点休息呀/)
  assert.match(out, /12-18 06:10（隔了2天）阿鲸：这两天天气真好/)
})

test('client.js R.phone shows Beijing time (UTC+8) and >=1h gap markers', () => {
  const mod = loadClient()
  const out = text(render(mod.__test.R.phone(SAMPLE)))
  assert.match(out, /12-16 00:30 阿鲸：睡了吗/)
  assert.match(out, /12-16 01:10 小圆子：还没呢/)
  assert.doesNotMatch(out, /01:10（隔了/)
  assert.match(out, /12-16 04:10（隔了3小时）阿鲸：早点休息呀/)
  assert.match(out, /12-18 06:10（隔了2天）阿鲸：这两天天气真好/)
})
