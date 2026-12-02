// 0.9.22（协调 11-28）：聊天里那一问删掉「这一步不花钱。」；情况超过 1,600 字时「吃喝玩」挪到截断线以内，总长不变
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askSituation, buildAsk, buildNoteAsk } from '../lib/chat-decide.js'

const play = { 附近: ['小茶馆：热茶 6、米糕 8', '面摊：阳春面 12'], 玩: ['保龄球馆：打一局 10'] }
const pad = (n) => '码头边上很热闹，'.repeat(n)
const turn = (s) => ({ turn_id: 'a1', kind: 'agency', packet: { reasons: ['wake'], messages: [{ role: 'system', content: '规矩' },
  { role: 'user', content: `【情况】\n${typeof s === 'string' ? s : JSON.stringify(s)}\n你想怎么做？` }] } })
const body = (text) => text.slice(0, text.indexOf('\n……（后面略）'))

test('the chat question no longer says the step costs nothing', () => {
  const ask = buildAsk(turn({ 现在: '下午' }))
  assert.doesNotMatch(ask, /这一步不花钱/)
  assert.match(ask, /最后单独一行写「【小镇打算】你要做的事」/)
  assert.doesNotMatch(buildNoteAsk('岛上的情况'), /这一步不花钱/)
})

test('a long situation keeps the whole eat-and-play block inside the 1,600 cut, after what woke her; the length stays', () => {
  const t = turn({ 刚才: ['[broke] 计划里一站没办成'], 附近: [pad(150)], 主题镇: { 说明: pad(60), 吃喝玩: play } })
  const got = askSituation(t)
  assert.ok(got.includes(JSON.stringify(play)), 'the block is whole')
  assert.ok(got.indexOf('"刚才"') < got.indexOf('"吃喝玩"'), 'what woke her stays first')
  assert.equal(body(got).length, 1600)
  assert.match(buildAsk(t), /面摊：阳春面 12/)
  assert.equal(got.split('"吃喝玩"').length, 2, 'moved, not copied')
})

test('already inside the cut, short, or not JSON: as before', () => {
  const inside = turn({ 吃喝玩: play, 附近: [pad(300)] })
  const raw = inside.packet.messages[1].content
  assert.equal(body(askSituation(inside)), raw.slice(0, 1600))
  const short = turn({ 现在: '下午', 主题镇: { 吃喝玩: play } })
  assert.equal(askSituation(short), short.packet.messages[1].content)
  const words = turn(pad(400))
  assert.equal(body(askSituation(words)), words.packet.messages[1].content.slice(0, 1600))
})

test('a long wake block before it: eat-and-play goes first so it still fits', () => {
  const got = askSituation(turn({ 刚才: [pad(200)], 吃喝玩: play, 附近: [pad(100)] }))
  assert.ok(got.includes(JSON.stringify(play)))
  assert.ok(got.indexOf('"吃喝玩"') < got.indexOf('"刚才"'))
})
