// 离线冒烟测试 dsh-peak-pause：不起 DSH、不碰真实会话，用假 ctx 把 apply() 跑起来。
// usage: "C:\Program Files\nodejs\node.exe" "D:\DeepSeek Harness\tmp\test-peak-pause.mjs"
//
// 覆盖三件事：
//   ① 高峰时段 pre-step 必须被拦住（不是"报错"，是"挂着不动"）；
//   ② 退出高峰后 tick 必须自动放行（这就是"平价时自动继续"）；
//   ③ 用户点停止（abort）必须立刻放行，不能焊死会话。

import { apply, peakPauseInternals } from '../index.js'

const { peakStatus, nextBoundary, normalizeWindows } = peakPauseInternals

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures += 1
}

// ───────────── ① 纯函数：峰谷判定与边界 ─────────────
const windows = normalizeWindows([])
const at = (text) => new Date(`${text}+08:00`)
const verdict = (text) => peakStatus(at(text), windows)

console.log('peakStatus:')
check('周二 10:00 = 高峰', verdict('2026-12-01T10:00:00').peak === true)
check('周二 12:00 = 平价（右开）', verdict('2026-12-01T12:00:00').peak === false)
check('周二 13:00 = 平价', verdict('2026-12-01T13:00:00').reason === 'offpeak')
check('周二 14:00 = 高峰', verdict('2026-12-01T14:00:00').peak === true)
check('周二 18:00 = 平价（右开）', verdict('2026-12-01T18:00:00').peak === false)
check('周六 10:00 = 周末平价', verdict('2026-12-05T10:00:00').reason === 'weekend')
check('国庆 2026-10-01 10:00 = 节假日平价', verdict('2026-10-01T10:00:00').reason === 'holiday')
check('调休上班的周六 2026-10-10 10:00 仍按周末算平价', verdict('2026-10-10T10:00:00').peak === false)

console.log('nextBoundary:')
const boundary = (text) => {
  const result = nextBoundary(at(text), windows)
  return result === null ? 'null' : `${result.clock.text}${result.peak ? '(入峰)' : '(退峰)'}`
}
check('周二 10:00 → 12:00 退峰', boundary('2026-12-01T10:00:00') === '2026-12-01 12:00(退峰)', boundary('2026-12-01T10:00:00'))
check('周二 12:30 → 14:00 入峰', boundary('2026-12-01T12:30:00') === '2026-12-01 14:00(入峰)', boundary('2026-12-01T12:30:00'))
check('周五 17:00 → 周五 18:00 退峰（不是跳到周一）', boundary('2026-12-04T17:00:00') === '2026-12-04 18:00(退峰)', boundary('2026-12-04T17:00:00'))
check('周五 19:00 → 周一 09:00 入峰', boundary('2026-12-04T19:00:00') === '2026-12-07 09:00(入峰)', boundary('2026-12-04T19:00:00'))

// ───────────── ② 假 ctx 跑 apply() ─────────────
const makeCtx = () => {
  const listeners = new Map()
  const holder = { registered: null }
  const ctx = {
    logger: { info: () => {}, warn: (m) => console.log('  [warn]', m) },
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
    on: (name, fn) => {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    agents: { currentInitiator: () => ({ id: 'sess-1' }) },
    webServer: {
      register: (opts) => {
        holder.registered = opts
        return () => {
          holder.registered = null
        }
      },
    },
  }
  return { ctx, listeners, holder }
}

const callState = async (holder) => {
  const bodies = []
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) {
      bodies.push(text)
    },
  }
  await holder.registered.handler({ url: '/peak-pause/state', method: 'GET' }, res)
  return JSON.parse(bodies[0])
}

console.log('\ngate（高峰拦截 + 退峰自动放行）:')
{
  // 时钟可拨：先把"现在"固定在周二 10:30（高峰），退峰后拨到 12:01
  let clockText = '2026-12-01T10:30:00'
  const { ctx, listeners, holder } = makeCtx()
  apply(ctx, { clock: () => at(clockText), tickMs: 1000 })

  const gate = listeners.get('agent/pre-step')
  check('agent/pre-step 已挂上', typeof gate === 'function')

  const state1 = await callState(holder)
  check('/state 报告高峰', state1.peak === true, `${state1.label} @ ${state1.wall}`)

  const ac = new AbortController()
  let released = false
  const running = (async () => {
    await gate({ step: 1, turn: 1, signal: ac.signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    released = true
  })()

  await new Promise((r) => setTimeout(r, 300))
  check('高峰时被拦住（300ms 未放行）', released === false)

  const state2 = await callState(holder)
  check('held 里有 sess-1', state2.held['sess-1'] !== undefined, JSON.stringify(state2.held))
  check('held 记录了 step', state2.held['sess-1']?.step === 1)
  check('nextChangeWall 指向 12:00', state2.nextChangeWall === '2026-12-01 12:00', String(state2.nextChangeWall))

  clockText = '2026-12-01T12:01:00' // 退峰
  await new Promise((r) => setTimeout(r, 1600))
  check('退峰后 tick 自动放行', released === true)
  await running
  const state3 = await callState(holder)
  check('放行后 held 清空', Object.keys(state3.held).length === 0)
}

console.log('\ngate（用户点停止 → 立刻放行）:')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, { clock: () => at('2026-12-01T15:00:00') })
  const gate = listeners.get('agent/pre-step')

  const ac = new AbortController()
  let released = false
  const running = (async () => {
    await gate({ step: 2, turn: 1, signal: ac.signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    released = true
  })()
  await new Promise((r) => setTimeout(r, 200))
  check('高峰中被拦住', released === false)
  ac.abort()
  await new Promise((r) => setTimeout(r, 50))
  check('abort 后放行', released === true)
  await running
}

console.log('\ngate（平价时段直接放行）:')
{
  const { ctx, listeners } = makeCtx()
  apply(ctx, { clock: () => at('2026-12-05T10:00:00') }) // 周六
  const gate = listeners.get('agent/pre-step')
  let released = false
  await gate({ step: 1, turn: 1, signal: new AbortController().signal }, () => {
    released = true
    return Promise.resolve({ kind: 'enter', messages: [] })
  })
  check('周末不看窗口，直接 next()', released === true)
}

console.log('\n门控开关:')
{
  const { ctx, listeners, holder } = makeCtx()
  apply(ctx, { enabled: false, clock: () => at('2026-12-01T15:00:00') })
  const state = await callState(holder)
  check('/state 报告 enabled=false 且 peak=true（只是不拦）', state.enabled === false && state.peak === true)
  const gate = listeners.get('agent/pre-step')
  let released = false
  await gate({ step: 1, turn: 1, signal: new AbortController().signal }, () => {
    released = true
    return Promise.resolve({ kind: 'enter', messages: [] })
  })
  check('enabled=false 时不拦', released === true)
}

console.log('\n紧急放行（override）:')
{
  // 单会话放行：紫点上点「继续」走的就是这条
  const { ctx, listeners, holder } = makeCtx()
  apply(ctx, { clock: () => at('2026-12-01T15:00:00') })
  const gate = listeners.get('agent/pre-step')

  const ac = new AbortController()
  let released = false
  const running = (async () => {
    await gate({ step: 1, turn: 1, signal: ac.signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    released = true
  })()
  await new Promise((r) => setTimeout(r, 200))
  check('急事之前：确实被拦住', released === false)

  const body = JSON.stringify({ sessionId: 'sess-1' })
  const chunks = [Buffer.from(body)]
  const req = {
    url: '/peak-pause/resume',
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield* chunks
    },
  }
  const bodies = []
  const res = { statusCode: 0, setHeader() {}, end: (t) => bodies.push(t) }
  await holder.registered.handler(req, res)
  const resumed = JSON.parse(bodies[0])
  check('POST /resume 返回 200 且带 untilWall', res.statusCode === 200 && typeof resumed.untilWall === 'string', resumed.untilWall)
  await new Promise((r) => setTimeout(r, 50))
  check('放行后挂住的那一步立刻继续', released === true)
  await running

  const state = await callState(holder)
  check('state.bypass.sessions 里有 sess-1', state.bypass?.sessions?.['sess-1'] !== undefined, JSON.stringify(state.bypass))
  check('放行后 held 清空', Object.keys(state.held).length === 0)

  // 同一个会话在本峰段内再来一步：不该再被拦
  let secondReleased = false
  await gate({ step: 2, turn: 1, signal: new AbortController().signal }, () => {
    secondReleased = true
    return Promise.resolve({ kind: 'enter', messages: [] })
  })
  check('override 期内下一步直接放行', secondReleased === true)

  // 退峰后再入峰：override 自动作废，重新开始拦
  const { ctx: ctx2, listeners: l2 } = makeCtx()
  let clock2 = '2026-12-02T09:30:00' // 隔天早高峰
  apply(ctx2, { clock: () => at(clock2) })
  const gate2 = l2.get('agent/pre-step')
  const ac2 = new AbortController()
  let r2 = false
  const run2 = (async () => {
    await gate2({ step: 1, turn: 1, signal: ac2.signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    r2 = true
  })()
  await new Promise((r) => setTimeout(r, 200))
  check('新的一天、新峰段：照常拦', r2 === false)
  ac2.abort()
  await new Promise((r) => setTimeout(r, 50))
  await run2
}

console.log('\n紧急放行（全部会话）:')
{
  const { ctx, listeners, holder } = makeCtx()
  apply(ctx, { clock: () => at('2026-12-01T15:00:00') })
  const gate = listeners.get('agent/pre-step')
  const ac = new AbortController()
  let released = false
  const running = (async () => {
    await gate({ step: 1, turn: 1, signal: ac.signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    released = true
  })()
  await new Promise((r) => setTimeout(r, 200))
  check('全部放行前：被拦住', released === false)

  const bodies = []
  const res = { statusCode: 0, setHeader() {}, end: (t) => bodies.push(t) }
  const req = {
    url: '/peak-pause/resume',
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('{}')
    },
  }
  await holder.registered.handler(req, res)
  const out = JSON.parse(bodies[0])
  check('POST /resume（无 sessionId）→ global 生效', out.bypass?.global?.wall !== undefined, JSON.stringify(out.bypass?.global))
  await new Promise((r) => setTimeout(r, 50))
  check('全部放行后挂住的会话继续', released === true)
  await running
}

console.log('\n手动停止 → 洋红状态（session/event 记账）:')
{
  const { ctx, listeners, holder } = makeCtx()
  await apply(ctx, { enabled: true, windows: [], maxHoldMs: 6 * 3600_000, tickMs: 15000 })
  const emit = (sessionId, event) => listeners.get('session/event')({ id: sessionId }, event)

  emit('sess-stop', { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  let state = await callState(holder)
  check('用户点停止 → stopped 记下这条会话', state.stopped?.['sess-stop'] !== undefined)

  emit('sess-stop', { type: 'turn/start', data: {} })
  state = await callState(holder)
  check('再次开跑 → stopped 自动清除', state.stopped?.['sess-stop'] === undefined)

  emit('sess-other', { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'system' } } } })
  state = await callState(holder)
  check('非用户原因的中断 → 不标记洋红', state.stopped?.['sess-other'] === undefined)

  emit('sess-done', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  state = await callState(holder)
  check('正常完成 → 不标记洋红', state.stopped?.['sess-done'] === undefined)
}

console.log(`\n${failures === 0 ? 'SMOKE TEST OK' : `SMOKE TEST FAILED (${failures})`}`)
process.exit(failures === 0 ? 0 : 1)
