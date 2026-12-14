/**
 * dsh-peak-pause — 峰时暂停 / 平价自动续跑（宿主半边）。
 *
 * ⚠️ 工作纪律（先读这段，别跳）
 *
 * Apply when：改本文件、或排查"峰时没停 / 平价没续 / 会话卡住不动 / 状态点颜色不对"。
 *
 *   1. 本文件是**宿主半边**：改完必须**重启 DSH** 才生效（刷新页面没用）。
 *      客户端半边是本包自己的 `client.js`（输入框上方的峰谷徽标），经 package.json
 *      `dsh.client` 声明、patch 行插入，**不依赖任何第三方插件的客户端代码**。
 *      先分清是哪半边，别改错地方。
 *   2. 门控只做一件事：在 **`agent/pre-step` 瀑布**里把这一步拦住，等平价时段再放行。
 *      **绝不 cancel / 不删消息 / 不改会话日志**：拦住的是"下一步"，
 *      已发生的对话与工具结果原样保留，放行后从原处接着跑。
 *   3. 判据必须与官方计价口径一致：DeepSeek 官方计费页（2026-12-01 实读）写的是
 *      **高峰 = 周一至周五 09:00–12:00、14:00–18:00（北京时间），法定节假日与周末全天平价**。
 *      官方原文：`Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday,
 *      excluding Chinese public holidays.`（UTC+8 换算即上面两段）。
 *      **改窗口前先回官网核对**：https://api-docs.deepseek.com/quick_start/pricing
 *   4. 节假日表只影响"落在工作日的法定节假日"。调休补班日一律是周末，本就不在高峰，
 *      所以**不需要**调休表，只需要放假日表（`OFF_DAYS`）。表外年份退化为"只看工作日"。
 *   5. 失败必须回退放行（fail-open）：判定抛错就当"非高峰"，
 *      宁可让用户多花点钱，也不能把会话永久卡死。
 *
 * 反例 ❌：用 `agent.cancel()` 停轮次（丢 in-flight 工具结果、续跑要重放，容易重复执行）；
 *      ❌ 在 pre-step 里无超时地 `await` 却不挂 abort 监听（用户点停止也解不开，会话焊死）；
 *      ❌ 自己拼"高峰时段"猜口径（必须回官网读，见第 3 条）。
 *
 * @module dsh-peak-pause
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

/** Cordis 插件名（= profiles\desktop\cordis.patch.yml 里 insert 的 id）。 */
export const name = 'peak-pause'

/** 依赖：`agents` 用来取当前 step 属于哪个 agent，`webServer` 挂状态路由给客户端。 */
export const inject = ['agents', 'webServer']

/** 北京时间固定 UTC+8（1991 年后无夏令时，不用 Intl，避免环境时区数据差异）。 */
const TZ_OFFSET_MIN = 480

/** 官方口径的高峰窗口（北京时间，周一到周五；节假日与周末全天平价）。 */
const DEFAULT_WINDOWS = Object.freeze([
  Object.freeze({ start: '09:00', end: '12:00' }),
  Object.freeze({ start: '14:00', end: '18:00' }),
])

/**
 * 法定节假日**放假日**表（只收官方公告里"放假"的日子；调休补班日不需要，理由见文件头第 4 条）。
 * 数据来源：国务院放假通知（经 holiday-cn 机读）——2026 公告 content_7047091、2027 公告 content_7085102。
 */
const OFF_DAYS = new Set([
  // 2026 元旦 1/1-1/3；春节 2/15-2/23；清明 4/4-4/6；劳动节 5/1-5/5；端午 6/19-6/21；
  // 中秋 9/25-9/27；国庆 10/1-10/7
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05',
  '2026-10-06', '2026-10-07',
  // 2027 元旦 1/1-1/3；春节 2/5-2/13；清明 4/3-4/5；劳动节 5/1-5/5；端午 6/9；
  // 中秋 9/15；国庆 10/1-10/7
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
  '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05',
  '2027-10-06', '2027-10-07',
])

/** 默认配置：可用 cordis.patch.yml 的 config 覆盖任意一项。 */
const DEFAULT_CONFIG = Object.freeze({
  /** 总开关；false = 完全不拦。 */
  enabled: true,
  /** 自定义高峰窗口（'HH:MM' 24 小时制，左闭右开）；留空用 DEFAULT_WINDOWS。 */
  windows: [],
  /** 单次最长拦截时长，超时**放行**（防插件自身逻辑坏掉把会话焊死）。默认 6 小时 > 最长峰段 4 小时。 */
  maxHoldMs: 6 * 60 * 60 * 1000,
  /** 后台判定间隔（毫秒）：每隔这么久检查一次是否已退出高峰，是则放行所有会话。 */
  tickMs: 15 * 1000,
  /**
   * 新会话的首轮不拦（默认开）。
   * 原因：会话标题要等第一次主请求的 header 落进日志后才会生成
   * （`@deepseek-ai/dsh-session-title` 的 `onRequestHeader` 才 `startPending`）。
   * 在 pre-step 就把第一步拦下 = 永远没有 header = 会话没有标题、内容一片空白、
   * 想往上翻也翻不动。所以「没有标题且还没产出过 assistant 消息」的会话，
   * 先放它把标题和首段内容生成出来，从第二次请求起再暂停。
   */
  graceNewSession: true,
  /**
   * 时钟注入（仅供离线测试用，生产留空 = 用系统时钟）。
   * YAML 配置里写不进函数，所以生产环境它永远是 null；
   * 存在的意义是让 `tmp\test-peak-pause.mjs` 能在平价/高峰之间来回切换，验证"退峰自动续跑"。
   */
  clock: null,
})

/** 把 'HH:MM' 转成当天分钟数；非法值返回 null。 */
function toMinutes(text) {
  if (typeof text !== 'string') return null
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

/** 归一化窗口配置：丢非法项、按开始时间排序；空则回退官方默认。 */
function normalizeWindows(raw) {
  const source = Array.isArray(raw) && raw.length > 0 ? raw : DEFAULT_WINDOWS
  const out = []
  for (const item of source) {
    const start = toMinutes(item?.start)
    const end = toMinutes(item?.end)
    if (start === null || end === null || end <= start) continue
    out.push({ start, end, label: `${pad2(Math.floor(start / 60))}:${pad2(start % 60)}-${pad2(Math.floor(end / 60))}:${pad2(end % 60)}` })
  }
  return out.length > 0 ? out.sort((a, b) => a.start - b.start) : normalizeWindows(DEFAULT_WINDOWS)
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

/**
 * 把绝对时间换算成北京时间墙上时钟。
 * 用 UTC+8 固定偏移而不是 Intl：本机 Node 的时区数据版本不影响判定结果。
 */
function wallClock(date) {
  const shifted = new Date(date.getTime() + TZ_OFFSET_MIN * 60_000)
  const year = shifted.getUTCFullYear()
  const month = shifted.getUTCMonth() + 1
  const day = shifted.getUTCDate()
  const hour = shifted.getUTCHours()
  const minute = shifted.getUTCMinutes()
  return {
    year,
    month,
    day,
    hour,
    minute,
    minutes: hour * 60 + minute,
    weekday: shifted.getUTCDay(), // 0=周日 … 6=周六
    dateKey: `${year}-${pad2(month)}-${pad2(day)}`,
    text: `${year}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}`,
  }
}

/** 某一时刻是否处于高峰计价，并给出原因与当前/下一个边界。 */
function peakStatus(date, windows) {
  const clock = wallClock(date)
  const inWindow = windows.find((window) => clock.minutes >= window.start && clock.minutes < window.end)
  if (OFF_DAYS.has(clock.dateKey)) {
    return { peak: false, reason: 'holiday', clock, label: '法定节假日 · 全天平价' }
  }
  if (clock.weekday === 0 || clock.weekday === 6) {
    return { peak: false, reason: 'weekend', clock, label: '周末 · 全天平价' }
  }
  if (inWindow !== undefined) {
    return { peak: true, reason: 'peak', clock, window: inWindow, label: `高峰 ${inWindow.label}` }
  }
  return { peak: false, reason: 'offpeak', clock, label: '平价时段' }
}

/**
 * 从 `from` 起按分钟向前找状态翻转点（最远 3 天）。
 * 分钟级扫描足够准（窗口都是整点），实现比手写边界数学简单得多，也不容易算错跨日。
 */
function nextBoundary(from, windows, limitMinutes = 3 * 24 * 60) {
  const startPeak = peakStatus(from, windows).peak
  for (let step = 1; step <= limitMinutes; step += 1) {
    const at = new Date(from.getTime() + step * 60_000)
    const verdict = peakStatus(at, windows)
    if (verdict.peak !== startPeak) {
      // 归一到整分，别把秒/毫秒带进展示
      at.setSeconds(0, 0)
      return { at, peak: verdict.peak, clock: verdict.clock }
    }
  }
  return null
}

/**
 * 宿主插件主体。
 * @param ctx - 宿主上下文（注入 agents / webServer）。
 * @param config - cordis.patch.yml 里这条 insert 的 config（可选）。
 */
export function apply(ctx, config = {}) {
  const log = (message) => ctx.logger?.info?.(`[peak-pause] ${message}`)
  const warn = (message) => ctx.logger?.warn?.(`[peak-pause] ${message}`)

  const settings = { ...DEFAULT_CONFIG, ...config }
  const windows = normalizeWindows(settings.windows)
  const enabled = settings.enabled !== false
  const maxHoldMs = Number.isFinite(settings.maxHoldMs) && settings.maxHoldMs > 0 ? settings.maxHoldMs : DEFAULT_CONFIG.maxHoldMs
  const tickMs = Number.isFinite(settings.tickMs) && settings.tickMs >= 1000 ? settings.tickMs : DEFAULT_CONFIG.tickMs
  const graceNewSession = settings.graceNewSession !== false

  /**
   * 写路由的一次性令牌（每进程随机）。
   *
   * 为什么需要：浏览器里**任何网页**都能向 `127.0.0.1:<port>` 发请求（localhost 不是安全边界，
   * 它只是"同机"），所以 `resume` / `force` 这种会改变行为的 POST 必须能证明调用方是
   * 本应用自己的页面。做法是：令牌只出现在 `GET /peak-pause/state` 的 JSON 里（跨站读不到
   * 响应体，因为没有 CORS 头），页面拿到后放进 `x-peak-pause-token` 头再调写路由。
   * 令牌不落盘、不进日志、重启即变。
   */
  const requestToken = randomBytes(24).toString('hex')

  /** 正在被拦的会话：sessionId → { since, step, promise, resolve, signal, onAbort, timer }。 */
  const holds = new Map()
  /** 手动停止（用户点停止）后被判为"已停止生成"的会话：sessionId → 毫秒时间戳。 */
  const stoppedByUser = new Map()
  /** 已经产出过 assistant 消息的会话：用来判断"这个会话是不是全新的"（新会话首轮不拦）。 */
  const seenOutput = new Set()

  /**
   * 紧急放行（override）：用户说"我有急事，现在就跑"。
   *   - `bypassUntil`：单个会话的放行截止时刻（默认放行到本次峰段结束）
   *   - `globalBypassUntil`：所有会话一起放行（点一次"全部继续"）
   * 放行是**只放不杀**：不 cancel、不改日志，只是让门直接开；
   * 到点（或退峰）后自动作废，下一个高峰照常拦。
   */
  const bypassUntil = new Map()
  let globalBypassUntil = 0

  /**
   * 在「全局放行」期间又被用户单独恢复暂停的会话。
   * 为什么需要它：`/repause` 只该影响一条会话，但全局放行会让 `isBypassed()` 对每条都返回
   * true——集合里的会话优先于 `globalBypassUntil` 生效，等全局放行到期/撤销时一起清掉。
   * 徽标自己永远不会触发全局放行；这是给 `/resume-all` 调用方留的正确回退路径。
   */
  const repaused = new Set()

  /**
   * 强制高峰（调试用）：把"现在就是高峰"焊到一个到期时刻。
   * 为什么需要它：真高峰一天只有 4 小时、还得是工作日，想验门/紫点/继续按钮得等到点。
   * 到点自动失效，**不会**改变真实判定。
   */
  let forcePeakUntil = 0
  const forcePeakActive = () => forcePeakUntil !== 0 && now().getTime() < forcePeakUntil

  /** 本峰段结束时刻（平价时段调用返回 now + 默认时长），用于给 override 定"管到什么时候"。 */
  const overrideUntil = (requestedMinutes) => {
    // 强制高峰模式下，"管到什么时候"就是强制到期时刻，别按真实时钟算
    if (forcePeakActive()) return forcePeakUntil
    const verdict = peakNow()
    const from = now()
    if (verdict.peak) {
      const boundary = nextBoundary(from, windows)
      // 峰段结束 = 下一个翻转点（必然是"退出高峰"）；拿不到就退回 maxHoldMs
      if (boundary !== null) return boundary.at.getTime()
      return from.getTime() + maxHoldMs
    }
    const minutes = Number.isFinite(requestedMinutes) && requestedMinutes > 0 ? requestedMinutes : 30
    return from.getTime() + minutes * 60_000
  }

  /** 这个会话现在有没有被 override 放行（已过期的顺手清掉）。 */
  function isBypassed(sessionId) {
    if (repaused.has(sessionId)) return false
    const at = now().getTime()
    if (globalBypassUntil !== 0 && at >= globalBypassUntil) globalBypassUntil = 0
    if (globalBypassUntil !== 0) return true
    if (globalBypassUntil === 0) repaused.clear()
    const until = bypassUntil.get(sessionId)
    if (until === undefined) return false
    if (at >= until) {
      bypassUntil.delete(sessionId)
      return false
    }
    return true
  }

  /** 当前时刻：生产用系统时钟，测试可用 settings.clock 注入（见 DEFAULT_CONFIG.clock）。 */
  const now = () => {
    if (typeof settings.clock === 'function') {
      const value = settings.clock()
      return value instanceof Date ? value : new Date()
    }
    return new Date()
  }

  const peakNow = () => {
    try {
      if (forcePeakActive()) {
        return { peak: true, reason: 'forced', clock: wallClock(now()), label: '强制高峰（调试，到期自动失效）' }
      }
      return peakStatus(now(), windows)
    } catch (error) {
      // fail-open：判定崩了就当平价，宁可多花钱也不卡死会话
      warn(`peak verdict failed, fail-open: ${String(error?.message ?? error)}`)
      return { peak: false, reason: 'fail-open', clock: wallClock(now()), label: '判定失败 · 按平价放行' }
    }
  }

  /** 放行一个被拦的会话（幂等）。 */
  function release(sessionId, why) {
    const entry = holds.get(sessionId)
    if (entry === undefined) return false
    holds.delete(sessionId)
    if (entry.timer !== null) clearTimeout(entry.timer)
    if (entry.signal !== null && entry.onAbort !== null) {
      try {
        entry.signal.removeEventListener('abort', entry.onAbort)
      } catch {
        /* 老 signal 可能不支持 remove，忽略 */
      }
    }
    entry.resolve()
    log(`released ${sessionId} (${why})`)
    return true
  }

  function releaseAll(why) {
    for (const sessionId of [...holds.keys()]) release(sessionId, why)
  }

  /** 当前 step 属于哪个 agent：优先 initiator（驱动器整段生命周期都挂在里面），再回退 payload。 */
  function agentIdOf(payload) {
    try {
      const agent = ctx.agents?.currentInitiator?.()
      if (agent !== undefined && agent !== null && agent.id !== undefined) return String(agent.id)
    } catch {
      /* 无 initiator 边界（例如非驱动器路径）时回退 */
    }
    const fromPayload = payload?.agent?.id
    return fromPayload === undefined || fromPayload === null ? '' : String(fromPayload)
  }

  /**
   * 读会话当前标题（没有标题服务 / 读失败都返回 undefined）。
   * 标题的有无是"这个会话是不是全新的"最便宜、最准的信号。
   */
  function titleOf(session) {
    if (session === undefined || session === null) return undefined
    try {
      const titles = ctx.get('sessionTitle')
      if (titles === undefined || titles === null) return undefined
      return titles.get(session)
    } catch {
      return undefined
    }
  }

  /**
   * 被拦之后补一个标题：`sessionTitle.refresh()` 会按第一条人类提示落一个兜底标题，
   * 或走一次很小的标题请求，不经过 agent 主请求，所以不花对话 token。
   * 没有它，高峰里新开的会话在侧栏就是一条无名记录，用户分不清在等什么。
   */
  function ensureTitle(session, sessionId) {
    if (titleOf(session) !== undefined) return
    try {
      const titles = ctx.get('sessionTitle')
      if (titles === undefined || titles === null || session === undefined || session === null) return
      void Promise.resolve(titles.refresh(session)).catch((error) => {
        warn(`title refresh for ${sessionId} failed: ${String(error?.message ?? error)}`)
      })
    } catch (error) {
      warn(`title refresh for ${sessionId} threw: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * `agent/pre-step` 瀑布：高峰时拦住这一步，等放行后再继续。
   * 不 cancel、不删消息——拦住的是"下一次模型请求"，不是已经发生的事。
   */
  async function gate(payload, next) {
    const pass = () => (typeof next === 'function' ? next() : Promise.resolve({ kind: 'enter', messages: [] }))
    if (!enabled) return pass()

    const sessionId = agentIdOf(payload)
    if (sessionId === '') return pass()

    // 已经有门在拦：等同一扇门（并发 pre-step 只会排一次队）
    const existing = holds.get(sessionId)
    if (existing !== undefined) {
      await existing.promise
      return pass()
    }

    if (!peakNow().peak) {
      // 平价时段真正跑起来了 → 这条会话不再是"被停止生成"
      stoppedByUser.delete(sessionId)
      return pass()
    }

    // 紧急放行：用户点过「继续」/「全部继续」，本峰段内直接放，不再拦
    if (isBypassed(sessionId)) {
      release(sessionId, 'bypass')
      return pass()
    }

    // 全新会话的首轮放行：没有标题 + 还没产出过 assistant 消息 → 让它先把标题和首段内容跑出来。
    // 否则会拦在"第一次主请求"之前，标题永远生不出来，聊天区一片空白。
    const session = payload?.agent?.session
    if (graceNewSession && session !== undefined && session !== null
      && !seenOutput.has(sessionId) && titleOf(session) === undefined) {
      log(`grace: new session ${sessionId} runs its first turn so the title and first reply can land`)
      return pass()
    }

    const entry = {
      since: Date.now(),
      step: Number.isFinite(Number(payload?.step)) ? Number(payload.step) : null,
      signal: payload?.signal ?? null,
      resolve: null,
      promise: null,
      timer: null,
      onAbort: null,
    }
    entry.promise = new Promise((resolve) => {
      entry.resolve = resolve
    })
    holds.set(sessionId, entry)

    // 已经是老会话（有标题）却被拦：这期间侧栏得能认出它是谁。没标题就补一个，代价极小。
    ensureTitle(session, sessionId)

    // 用户点停止 / 轮次被取消 → 立刻放行，让 loop 的 throwIfAborted 正常收尾
    if (entry.signal !== null && typeof entry.signal.addEventListener === 'function') {
      entry.onAbort = () => release(sessionId, 'abort')
      try {
        entry.signal.addEventListener('abort', entry.onAbort, { once: true })
      } catch {
        entry.onAbort = null
      }
      if (entry.signal.aborted === true) release(sessionId, 'abort')
    }

    // 防焊死：超过 maxHoldMs 仍没退出高峰（插件逻辑坏了 / 系统时钟乱了）就放行，记为"本峰内已放行"
    entry.timer = setTimeout(() => {
      warn(`hold for ${sessionId} exceeded ${maxHoldMs}ms, releasing to avoid a wedged session`)
      release(sessionId, 'max-hold')
    }, maxHoldMs)
    if (typeof entry.timer.unref === 'function') entry.timer.unref()

    log(`held ${sessionId} at step ${entry.step} — waiting for off-peak`)
    await entry.promise
    return pass()
  }

  ctx.effect(() => ctx.on('agent/pre-step', (payload, next) => gate(payload, next)), 'peak-pause: pre-step gate')

  // 后台巡查：退出高峰就放行全部（这是"平价时自动继续"的唯一触发点）
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (holds.size === 0) return
      const verdict = peakNow()
      if (verdict.peak) return
      releaseAll(`off-peak (${verdict.reason})`)
    }, tickMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'peak-pause: off-peak tick')

  // 记录"用户手动停止生成"的会话，供状态点显示；会话重新跑起来就清掉
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        try {
          const sessionId = String(session?.id ?? event?.sessionId ?? '')
          if (sessionId === '') return
          const type = event?.type
          if (type === 'assistant/message') {
            // 有过模型输出 = 不再是"全新会话"，之后的请求照常拦
            seenOutput.add(sessionId)
            return
          }
          if (type === 'turn/end') {
            const stopped = event?.data?.reason?.kind === 'aborted' && event?.data?.reason?.reason?.kind === 'user'
            if (stopped) stoppedByUser.set(sessionId, Date.now())
            return
          }
          if (type === 'turn/start') stoppedByUser.delete(sessionId)
        } catch (error) {
          warn(`session/event handler failed: ${String(error?.message ?? error)}`)
        }
      }),
    'peak-pause: session/event tracking',
  )

  // 插件卸载：把所有还在等的门解开，别把会话留在半空
  ctx.effect(() => () => releaseAll('disposed'), 'peak-pause: dispose')

  if (ctx.webServer !== undefined && typeof ctx.webServer.register === 'function') {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'prefix',
          path: '/peak-pause',
          handler: async (req, res) => {
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            const route = url.pathname.slice('/peak-pause'.length) || '/'
            /** 测试里直接调 handler 时可能没有 headers 对象；真实 Node 请求一定有。 */
            const headers = req.headers ?? {}
            const send = (status, body) => {
              const text = JSON.stringify(body)
              res.statusCode = status
              res.setHeader('content-type', 'application/json; charset=utf-8')
              res.setHeader('cache-control', 'no-store')
              res.end(text)
            }
            /** 读请求体（POST 的 JSON 都很小，攒完再 parse；超 64 KB 直接无视）。 */
            const readBody = async () => {
              const chunks = []
              let size = 0
              for await (const chunk of req) {
                size += chunk.length
                if (size > 64 * 1024) break
                chunks.push(chunk)
              }
              if (chunks.length === 0) return {}
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
                return parsed !== null && typeof parsed === 'object' ? parsed : {}
              } catch {
                return {}
              }
            }
            /**
             * 来源校验：只接受「本应用自己的页面」发来的请求。
             *   - `Sec-Fetch-Site` 由浏览器强制写入、页面脚本改不了：同源 = `same-origin`；
             *     别的站点发来是 `cross-site` / `same-site`（同站不同端口，例如另一个 localhost 服务）。
             *   - 非浏览器客户端（curl / 离线测试 / 本机其他进程）不带这个头 → 视为本机可信进程。
             *   - `Origin` 若存在，必须是 127.0.0.1 / localhost，挡住从公网页面发起的请求。
             */
            /**
             * 来源校验：浏览器对跨源请求总会写 `Origin`，页面脚本改不了它。
             *   - 没有 `Origin` → 非浏览器客户端（curl / 本机脚本），本机可信；
             *   - `Origin: null` → 桌面壳 / file: / 沙箱 iframe；此时若 `Sec-Fetch-Site: cross-site` 说明是网页里被沙箱化的跨站请求 → 拒；
             *   - 有真实 `Origin` → 只放回环（127.0.0.1 / localhost / ::1）或桌面壳 scheme（dsh-app: / file:）。
             */
            const originAllowed = () => {
              const origin = headers.origin
              const site = headers['sec-fetch-site']
              if (typeof origin !== 'string' || origin === '') return true
              if (origin === 'null') return site !== 'cross-site'
              try {
                const parsed = new URL(origin)
                const host = parsed.hostname
                const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
                const shell = parsed.protocol === 'dsh-app:' || parsed.protocol === 'file:'
                return loopback || shell
              } catch {
                return false
              }
            }
            /** 写路由要求令牌一致（GET 只读，不要求：跨站本来就读不到响应体）。 */
            const writeAllowed = () => {
              const given = headers['x-peak-pause-token']
              if (typeof given !== 'string' || given.length !== requestToken.length) return false
              return timingSafeEqual(Buffer.from(given), Buffer.from(requestToken))
            }

            const snapshot = () => {
              const verdict = peakNow()
              const boundary = nextBoundary(now(), windows)
              const held = {}
              for (const [sessionId, entry] of holds) held[sessionId] = { since: entry.since, step: entry.step }
              const stopped = {}
              for (const [sessionId, at] of stoppedByUser) stopped[sessionId] = at
              const bypass = {}
              for (const [sessionId, until] of bypassUntil) {
                if (now().getTime() >= until) bypassUntil.delete(sessionId)
                else bypass[sessionId] = { until, wall: wallClock(new Date(until)).text }
              }
              const global =
                globalBypassUntil === 0 || now().getTime() >= globalBypassUntil
                  ? null
                  : { until: globalBypassUntil, wall: wallClock(new Date(globalBypassUntil)).text }
              // 全局放行没了，单独「恢复暂停」的标记也就没有意义了
              if (global === null) repaused.clear()
              return {
                ok: true,
                enabled,
                peak: verdict.peak,
                reason: verdict.reason,
                label: verdict.label,
                wall: verdict.clock.text,
                nextChangeAt: boundary === null ? null : boundary.at.getTime(),
                nextChangeWall: boundary === null ? null : boundary.clock.text,
                nextChangePeak: boundary === null ? null : boundary.peak,
                windows: windows.map((window) => window.label),
                bypass: {
                  global,
                  sessions: bypass,
                  repaused: [...repaused],
                },
                forced: forcePeakActive()
                  ? { until: forcePeakUntil, wall: wallClock(new Date(forcePeakUntil)).text }
                  : null,
                graceNewSession,
                token: requestToken,
                held,
                stopped,
              }
            }
            try {
              if (!originAllowed()) {
                send(403, { ok: false, error: 'cross-origin request rejected' })
                return
              }
              if ((req.method === 'POST' || req.method === 'PATCH') && !writeAllowed()) {
                send(403, {
                  ok: false,
                  error: 'missing or invalid x-peak-pause-token (GET /peak-pause/state returns it)',
                })
                return
              }
              if (route === '/state' && (req.method === 'GET' || req.method === 'HEAD')) {
                send(200, snapshot())
                return
              }
              /**
               * 紧急放行（单会话）：`POST /peak-pause/resume`，body `{ sessionId, minutes? }`。
               *   - **必须带 sessionId**：徽标只允许会话级放行；缺了直接 400，
               *     绝不降级成"全体放行"（1.2.0 的 bug：空体把别的会话也放开了）。
               *   - 全部放行另有独立路由 `/peak-pause/resume-all`，且必须 `{ confirm: "all" }`。
               * 默认管到本次峰段结束；平价时段调用则按 `minutes`（默认 30）分钟。
               */
              if (route === '/resume' && (req.method === 'POST' || req.method === 'PATCH')) {
                const body = await readBody()
                const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : null
                if (sessionId === null) {
                  send(400, {
                    ok: false,
                    error: 'sessionId required (use POST /peak-pause/resume-all {"confirm":"all"} to release every session)',
                  })
                  return
                }
                repaused.delete(sessionId)
                const until = overrideUntil(Number(body.minutes))
                bypassUntil.set(sessionId, until)
                release(sessionId, 'bypass')
                log(`override until ${wallClock(new Date(until)).text} (${sessionId})`)
                send(200, { ...snapshot(), resumed: sessionId, until, untilWall: wallClock(new Date(until)).text })
                return
              }
              /**
               * 恢复暂停（撤销放行）：`POST /peak-pause/repause`，body `{ sessionId }` 或 `{ all: true }`。
               * 只清放行标记，不取消、不动已经在跑的请求；被挂起的会话保持挂起。
               * 徽标放行后再点一次走这条（第二击 = 撤销，而不是"再放行一次"）。
               */
              if (route === '/repause' && (req.method === 'POST' || req.method === 'PATCH')) {
                const body = await readBody()
                const all = body.all === true
                const sessionId = typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : null
                if (!all && sessionId === null) {
                  send(400, { ok: false, error: 'sessionId or {"all":true} required' })
                  return
                }
                if (all) {
                  bypassUntil.clear()
                  globalBypassUntil = 0
                  repaused.clear()
                  log('repaused every session (bypass cleared)')
                  send(200, { ...snapshot(), repaused: 'all' })
                  return
                }
                bypassUntil.delete(sessionId)
                // 全局放行还在时，单条「恢复暂停」必须能压过它
                if (globalBypassUntil !== 0 && now().getTime() < globalBypassUntil) repaused.add(sessionId)
                log(`repaused ${sessionId} (bypass cleared)`)
                send(200, { ...snapshot(), repaused: sessionId })
                return
              }
              /**
               * 全部放行：`POST /peak-pause/resume-all`，body 必须 `{ confirm: "all" }`。
               * 徽标永不调用；保留给明确知道后果的调用方（例如排查脚本）。
               */
              if (route === '/resume-all' && (req.method === 'POST' || req.method === 'PATCH')) {
                const body = await readBody()
                if (body.confirm !== 'all') {
                  send(400, { ok: false, error: '{"confirm":"all"} required' })
                  return
                }
                const until = overrideUntil(Number(body.minutes))
                globalBypassUntil = until
                repaused.clear()
                releaseAll('bypass-global')
                log(`override until ${wallClock(new Date(until)).text} (all sessions)`)
                send(200, { ...snapshot(), resumed: 'all', until, untilWall: wallClock(new Date(until)).text })
                return
              }
              /**
               * 调试开关：`POST /peak-pause/force`，body `{ on?: boolean, minutes?: number }`。
               * 为什么有它：真高峰一天只有 4 小时且限工作日，想验"门 / 紫点 / 继续按钮"
               * 不能靠等到点。开起来后判定一律视为高峰，`minutes` 默认 10 分钟，到点自动失效。
               * `{ on: false }` 立即关闭。**它不写日志、不改配置，纯内存、重启即没。**
               */
              if (route === '/force' && (req.method === 'POST' || req.method === 'PATCH')) {
                const body = await readBody()
                if (body.on === false) {
                  forcePeakUntil = 0
                  releaseAll('force-off')
                  log('force peak off')
                } else {
                  const minutes = Number.isFinite(Number(body.minutes)) && Number(body.minutes) > 0 ? Number(body.minutes) : 10
                  forcePeakUntil = now().getTime() + minutes * 60_000
                  log(`force peak on for ${minutes} min (until ${wallClock(new Date(forcePeakUntil)).text})`)
                }
                send(200, { ...snapshot(), forced: forcePeakActive() })
                return
              }
              send(404, { ok: false, error: `unknown route ${route}` })
            } catch (error) {
              send(500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
      'peak-pause: state route',
    )
  }

  log(`ready — windows ${windows.map((window) => window.label).join(', ') || 'none'} (Asia/Shanghai, Mon-Fri)${enabled ? '' : ', DISABLED'}`)
}

/**
 * 纯函数出口（只给离线测试用：`test\internals.test.mjs`）。
 * 生产代码不要从宿主插件里 import 这些，宿主只调 `apply()`。
 */
export const peakPauseInternals = Object.freeze({
  peakStatus,
  nextBoundary,
  wallClock,
  normalizeWindows,
})
