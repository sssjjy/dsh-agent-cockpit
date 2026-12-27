/* 追问卡必须在同步后仍然被认作「追问」，不能变回「新建」。
 *
 * 背景：followUp 只是前端本地标记，中枢投影不返回它；卡片一旦从服务端
 * 同步回来，标记就丢了。第一版按 cardId 记索引——但中枢未必沿用本地 id，
 * 于是仍然匹配不上（用户第二次反馈）。现在按「会话 + 计划时间」匹配。
 */
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function method(name, indent = '    ') {
  const a = source.indexOf(indent + 'function ' + name + '(')
  assert.ok(a >= 0, 'missing ' + name)
  const b = source.indexOf('\n' + indent + '}\n', a)
  return source.slice(a, b + indent.length + 3)
}

const store = {}
const c = {
  localStorage: {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v) },
    removeItem: (k) => { delete store[k] }
  },
  BRAIN_FOLLOWUP_KEY: 'dsh.my-taskboard.brain.followUps.v1',
  BRAIN_FOLLOWUP_WINDOW: 3 * 60 * 1000,
  JSON, Object, String, Number, Array, Date, Math,
  toTime: (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)
}
vm.createContext(c)
vm.runInContext(
  method('readBrainFollowUps') + '\n' + method('brainFollowUpMatched') + '\n' + method('applyBrainFollowUps'),
  c
)

const KEY = 'dsh.my-taskboard.brain.followUps.v1'
const writeIndex = (rows) => { store[KEY] = JSON.stringify(rows) }

/* —— ① 空索引：不动卡片 —— */
const plain = [{ id: 'a', sessionId: 's1' }]
assert.equal(c.applyBrainFollowUps(plain), plain, '无索引时原样返回')
assert.equal(plain[0].followUp, undefined, '不会给普通卡加追问标记')

/* —— ② 核心回归：中枢换了卡片 id，仍要按「会话 + 时间」认出追问 —— */
writeIndex([{ cardId: 'local-1', sessionId: 's1', scheduleAt: 1770000000000, at: Date.now() }])
const renamed = [{ id: 'server-xyz', sessionId: 's1', scheduleAt: 1770000000000, title: '提醒我交报告' }]
c.applyBrainFollowUps(renamed)
assert.equal(renamed[0].followUp, true, '卡片 id 变了也要认出这是追问（这是被反馈两次的那个 bug）')

/* —— ③ 同一会话排了另一条不同时间的追问：不能串 —— */
const other = [{ id: 'server-2', sessionId: 's1', scheduleAt: 1770000000000 + 60 * 60 * 1000 }]
c.applyBrainFollowUps(other)
assert.equal(other[0].followUp, undefined, '同会话不同时间的是另一条任务，不误标')

/* —— ④ 会话不同：不标 —— */
const stranger = [{ id: 'server-3', sessionId: 's2', scheduleAt: 1770000000000 }]
c.applyBrainFollowUps(stranger)
assert.equal(stranger[0].followUp, undefined, '不同会话不误标')

/* —— ⑤ 卡片缺 sessionId：只有明确追问来源或同工作区同标题时才补上，绝不误伤普通新建定时任务 —— */
writeIndex([{ cardId: 'local-9', sessionId: 's3', scheduleAt: 1770000000000, workspaceId: 'ws-c', title: '追问进度', at: Date.now() }])
const noSidSameFollow = [{ id: 'server-9', workspaceId: 'ws-c', title: '追问进度', scheduleAt: 1770000000000 }]
c.applyBrainFollowUps(noSidSameFollow)
assert.equal(noSidSameFollow[0].followUp, true, '同工作区同标题缺 sessionId 的追问卡仍可补回')
assert.equal(noSidSameFollow[0].sessionId, 's3', '缺 sessionId 时用索引补上')

const noSidBySource = [{ id: 'server-9b', workspaceId: 'ws-c', source: 'followup', title: '改过标题', scheduleAt: 1770000000000 }]
c.applyBrainFollowUps(noSidBySource)
assert.equal(noSidBySource[0].followUp, true, '带 source=followup 缺 sessionId 的追问卡仍可补回')
assert.equal(noSidBySource[0].sessionId, 's3')

/* —— ⑤b 回归（2026-12-26）：不同/同工作区的新建定时任务与定时追问相隔 3 分钟内，绝不能被误判成追问 —— */
const newTasksNearFollow = [
  { id: 'new-ws-a', workspaceId: 'ws-a', title: '工作区A新建任务', scheduleAt: 1770000000000 - 60000 },
  { id: 'new-ws-b', workspaceId: 'ws-b', source: 'direct', title: '工作区B新建任务', scheduleAt: 1770000000000 },
  { id: 'new-ws-c', workspaceId: 'ws-c', title: '工作区C另一个新建任务', scheduleAt: 1770000000000 + 30000 }
]
c.applyBrainFollowUps(newTasksNearFollow)
assert.equal(newTasksNearFollow[0].followUp, undefined, '其他工作区的新建定时任务不能被误判成追问')
assert.equal(newTasksNearFollow[0].sessionId, undefined, '其他工作区的新建定时任务不能被写入追问 sessionId')
assert.equal(newTasksNearFollow[1].followUp, undefined, 'source=direct 的新建定时任务不能被误判成追问')
assert.equal(newTasksNearFollow[2].followUp, undefined, '同工作区不同标题的新建定时任务不能被误判成追问')

/* —— ⑥ 兼容老格式（{cardId:{sessionId,at}}） —— */
store[KEY] = JSON.stringify({ 'local-old': { sessionId: 's4', at: Date.now() } })
const legacy = [{ id: 'server-old', sessionId: 's4' }]
c.applyBrainFollowUps(legacy)
assert.equal(legacy[0].followUp, true, '第一版按 cardId 存的对象格式仍能读')

/* —— ⑦ 脏数据不炸 —— */
store[KEY] = '{oops'
assert.equal(c.readBrainFollowUps().length, 0, '坏 JSON 回落成空索引')

/* —— ⑧ 自愈：有 sessionId + 从没启动 = 追问卡 ——
 * 这是索引写失败 / 旧版本建的卡的兜底。
 *
 * 2026-12-05 修正：以前这里要求「定了时间」（scheduleAt>0），结果用户把追问
 * 改成「立即执行」后（scheduleAt=0）卡片立刻不被认成追问卡，从待执行里消失、
 * 也无法点运行。追问有两种（定时 / 立即），判定不该看定没定时。
 * 反过来也不能只看「有会话+没跑过」：一批历史 direct 卡 launchedAt 是 0
 * 但确实跑过，所以中枢给了 source 时以 source 为准。 */
assert.equal(source.includes("if (!card.sessionId || card.launchedAt) return false"), true, '有保守自愈判定')
assert.equal(source.includes("if (card.source === 'followup') return true"), true, '中枢 source 优先')
/* 把判定逻辑抠出来单独跑，避免依赖整页渲染。 */
const judgeFn = vm.runInContext(
  '(function(card){ if (!card || !card.id) return false;' +
  ' if (card.followUp) return true;' +
  ' if (!card.sessionId || card.launchedAt) return false;' +
  " if (card.source === 'followup') return true;" +
  ' return Number(card.scheduleAt) > 0 })',
  c
)
assert.equal(judgeFn({ id: 'a', sessionId: 's9', launchedAt: 0, scheduleAt: 1770000000000 }), true,
  '没启动过且定了时间的会话卡 = 追问')
assert.equal(judgeFn({ id: 'b', sessionId: 's8', launchedAt: 1770000000000, scheduleAt: 1770000000000 }), false,
  '启动过的卡不算追问')
assert.equal(judgeFn({ id: 'c', sessionId: '', launchedAt: 0, scheduleAt: 0 }), false,
  '没有会话的卡不算追问')
assert.equal(judgeFn({ id: 'd', sessionId: 's7', launchedAt: 0, scheduleAt: 0, source: 'followup' }), true,
  '立即执行的追问卡（source=followup, scheduleAt=0）仍算追问')
assert.equal(judgeFn({ id: 'e', sessionId: 's6', launchedAt: 0, scheduleAt: 0, source: 'direct' }), false,
  '历史 direct 卡（launchedAt=0 但跑过）不能被误判成追问')

/* —— ⑨ 接线检查 —— */
assert.match(source, /function markBrainFollowUp\(cardId, sessionId, scheduleAt, meta\)/, '写索引带上计划时间与工作区/标题')
assert.match(source, /markBrainFollowUp\(followCard\.id, task\.followUpSessionId, scheduleAt, \{/, '建追问卡时写索引')
assert.match(source, /function brainFollowUpMatched\(card, index\)/, '按会话+时间匹配')
assert.match(source, /brainFollowUpMatched\(card, brainFollowUps\)/, '编辑识别也用同一匹配')
assert.match(source, /const isFollowCard = isBrainFollowUpCard\(dcCard\)/, '待执行过滤用合成判定')
assert.match(source, /var isFollow = isBrainFollowUpCard\(entry\)/, '列表行标记用合成判定')

console.log('PASS: 追问卡同步后仍是追问（会话+时间匹配，id 变了也不丢）')