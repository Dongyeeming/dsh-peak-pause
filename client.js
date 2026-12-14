/**
 * dsh-peak-pause — 峰时暂停 / 平价自动续跑（浏览器半边）：输入框上方的峰谷徽标。
 *
 * ⚠️ 工作纪律（先读这段，别跳）
 *
 * Apply when：改这个徽标的文案 / 颜色 / 点击行为，或排查"徽标不出现 / 点了没反应"。
 *
 *   1. 本文件是**浏览器半边**，经 package.json 的 `dsh.client` 声明、patch 行插入。
 *      宿主半边是同目录 `index.js`（门控 + `/peak-pause/*` 路由）。
 *      ⚠️ 改完宿主半边要重启 DSH；改本文件在生产构建下同样需要重载客户端模块。
 *      本文件**不得**读取或修改任何第三方插件的 DOM / 样式 / 源码。
 *   2. 唯一数据源是 `GET /peak-pause/state`（同源，宿主半边提供）。本文件**不自己算峰谷**，
 *      也不缓存判定结果——口径只有宿主一处，避免两边打架。
 *   3. 点击语义：高峰时 = 放行**本会话**（`POST /peak-pause/resume`，必须带 sessionId）；
 *      已放行时 = 恢复暂停（`POST /peak-pause/repause`）；平价时 = 展开/收起说明。
 *      徽标**不发送任何 prompt**，也**永不**调用全局放行；拿不到 sessionId 就只提示、不发请求。
 *   4. 资源纪律：轮询计时器、visibility 监听全部在 effect 里注册并返回清理函数；
 *      样式用局部 <style> 元素随组件卸载回收。组件工厂里**不许**有副作用。
 *   5. 失败必须安静降级：路由不存在 / 宿主半边未启用时，徽标**不渲染**，不报错、不弹窗。
 *
 * 反例 ❌：在客户端里复制一份峰谷时段表（口径漂移）；❌ 用 setInterval 却不清理（多会话叠加轮询）；
 *      ❌ 高峰时点徽标却提交空 prompt（会被宿主当成新输入）。
 */

window.__ModuleLoader__.load({
	id: 'dsh-peak-pause',
	factory(require) {
		const React = require('react')
		const h = React.createElement

		/** 高峰用红色（醒目、与错误/停止语义一致）；平价用绿，关闭/未知用灰。 */
		const C_PEAK = '#ef4444'
		const C_OFF = '#16a34a'
		const C_IDLE = '#94a3b8'

		/** 状态路由（与 index.js 里 webServer.register 的 path 必须逐字一致）。 */
		const STATE_URL = '/peak-pause/state'
		const RESUME_URL = '/peak-pause/resume'
		const REPAUSE_URL = '/peak-pause/repause'
		const POLL_MS = 10 * 1000

		/**
		 * 写路由令牌：宿主在 `GET /peak-pause/state` 里下发，页面脚本从同源响应中读，
		 * 调 POST 时放进 `x-peak-pause-token`。跨站页面读不到这个响应体（没有 CORS 头），
		 * 所以拿不到令牌就改不了状态。旧版宿主不下发 → 为 null，此时不带这个头（向后兼容）。
		 */
		let writeToken = null

		const TEXT = {
			zh: {
				peak: '峰时·暂停',
				held: (n) => `峰时·暂停 ${n}`,
				bypass: '峰时·放行',
				off: '平价',
				disabled: '已关闭',
				busy: '放行中…',
				repausing: '恢复中…',
				done: '已放行',
				repaused: '已恢复暂停',
				noSession: '未识别会话',
				fail: '放行失败',
				titleNoSession: '这个位置拿不到会话标识：为避免误放行别的会话，这里不做任何修改。请在会话输入框上方操作。',
				titlePeak: (wall, next) => `高峰时段（${wall}）：每一步模型请求会挂起等待，平价后自动续跑。\n下一次切换：${next}\n点击 = 放行当前会话直到本峰段结束。`,
				titleHeld: (wall, next, n) => `高峰时段（${wall}）：当前有 ${n} 个会话被挂起。\n下一次切换：${next}\n点击 = 放行当前会话。`,
				titleOff: (wall, next) => `平价时段（${wall}）：任务正常跑。\n下一次切换：${next}\n点击 = 查看时段窗口。`,
				titleBypass: (wall, until) => `高峰时段（${wall}）：本会话已放行至 ${until}。等窗口结束才会恢复自动暂停。`,
				detail: (windows) => `高峰窗口：${windows}\n（北京时间，周一至周五；周末与法定节假日全天平价）`,
				detailOff: '当前不在高峰，无需操作。',
			},
			en: {
				peak: 'Peak · paused',
				held: (n) => `Peak · ${n}`,
				bypass: 'Peak · released',
				off: 'Off-peak',
				disabled: 'Pause off',
				busy: 'Releasing…',
				repausing: 'Pausing…',
				done: 'Released',
				repaused: 'Paused again',
				noSession: 'No session',
				fail: 'Release failed',
				titleNoSession: 'No session id is available here. Nothing is changed — releasing from here could unpause other chats. Use the badge above a session composer.',
				titlePeak: (wall, next) => `Peak pricing (${wall}): each model request waits here and resumes automatically off-peak.\nNext switch: ${next}\nClick to release this session for the rest of the peak window.`,
				titleHeld: (wall, next, n) => `Peak pricing (${wall}): ${n} session(s) waiting.\nNext switch: ${next}\nClick to release this session.`,
				titleOff: (wall, next) => `Off-peak (${wall}): requests run normally.\nNext switch: ${next}\nClick to show the peak windows.`,
				titleBypass: (wall, until) => `Peak pricing (${wall}): this session is released until ${until}.`,
				detail: (windows) => `Peak windows: ${windows}\n(Asia/Shanghai, Mon–Fri; weekends and Chinese public holidays are off-peak all day)`,
				detailOff: 'Not peak right now — nothing to do.',
			},
		}

		const CSS = [
			'.dsh-pp-dock{display:flex;flex-direction:column;align-items:flex-end;gap:6px;padding:0 2px 2px;font-size:12px;line-height:1.4;max-width:100%;min-width:0;flex:0 0 auto}',
			'.dsh-pp-pill{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto;white-space:nowrap;max-width:100%;',
			'border:1px solid color-mix(in srgb,currentColor 22%,transparent);',
			'background:color-mix(in srgb,currentColor 8%,transparent);color:inherit;border-radius:999px;padding:2px 8px;cursor:pointer;',
			'font:inherit;transition:background .15s ease,opacity .15s ease}',
			'.dsh-pp-pill:hover{background:color-mix(in srgb,currentColor 14%,transparent)}',
			'.dsh-pp-pill:disabled{cursor:default;opacity:.6}',
			'.dsh-pp-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:0 0 auto}',
			'.dsh-pp-more{align-self:flex-end;max-width:min(520px,100%);opacity:.75;white-space:pre-line;text-align:right}',
		].join('')

		function pickTexts() {
			const tag =
				(typeof navigator !== 'undefined' && navigator.language) ||
				(typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) ||
				'zh'
			return String(tag).toLowerCase().indexOf('zh') === 0 ? TEXT.zh : TEXT.en
		}

		/** 会话标识：宿主 slot 的 standard props 在 0.2.x 里以 sessionId 为准，兼容 session.id 形态。 */
		function sessionIdOf(props) {
			if (props === undefined || props === null) return null
			const direct = props.sessionId
			if (typeof direct === 'string' && direct !== '') return direct
			const session = props.session
			if (session !== undefined && session !== null && typeof session.id === 'string' && session.id !== '') return session.id
			return null
		}

		async function fetchState() {
			const response = await fetch(STATE_URL, { cache: 'no-store', headers: { accept: 'application/json' } })
			if (!response.ok) throw new Error(`state ${response.status}`)
			const body = await response.json()
			if (body === null || typeof body !== 'object' || body.ok !== true) throw new Error('state payload')
			if (typeof body.token === 'string' && body.token !== '') writeToken = body.token
			return body
		}

		/** 两个写路由共用同一套头（令牌 + JSON）；`sessionId` 必须有值，绝不发空体。 */
		async function postSession(url, sessionId) {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json',
					...(writeToken === null ? {} : { 'x-peak-pause-token': writeToken }),
				},
				body: JSON.stringify({ sessionId }),
			})
			if (!response.ok) throw new Error(`${url} ${response.status}`)
			return response.json()
		}

		const postResume = (sessionId) => postSession(RESUME_URL, sessionId)
		const postRepause = (sessionId) => postSession(REPAUSE_URL, sessionId)

		/** 一次快照 → 一个可绘制视图。纯函数，便于单独验证。 */
		function viewOf(state, texts) {
			const held = state.held !== null && typeof state.held === 'object' ? Object.keys(state.held) : []
			const bypass = state.bypass !== null && typeof state.bypass === 'object' ? state.bypass : {}
			const sessions = bypass.sessions !== null && typeof bypass.sessions === 'object' ? bypass.sessions : {}
			const repaused = Array.isArray(bypass.repaused) ? bypass.repaused : []
			return {
				enabled: state.enabled !== false,
				peak: state.peak === true,
				heldCount: held.length,
				heldSessions: held,
				bypassSessions: sessions,
				repausedSessions: new Set(repaused),
				globalBypass: bypass.global === undefined ? null : bypass.global,
				forced: state.forced === undefined ? null : state.forced,
				windows: Array.isArray(state.windows) && state.windows.length > 0 ? state.windows : ['09:00-12:00', '14:00-18:00'],
				wall: typeof state.wall === 'string' ? state.wall : '',
				nextWall: typeof state.nextChangeWall === 'string' ? state.nextChangeWall : '—',
				label: typeof state.label === 'string' ? state.label : '',
			}
		}

		/** 这一条会话是否已被放行：单会话放行优先；被单独「恢复暂停」的会话压过全局放行。 */
		function releasedOf(view, sessionId) {
			if (sessionId === null) return false
			if (view.bypassSessions[sessionId] !== undefined) return true
			return view.globalBypass !== null && !view.repausedSessions.has(sessionId)
		}

		/** 徽标主文案：顺序必须是 放行 → 挂起数 → 峰时 → 平价，否则"已放行"会被写成"峰时·暂停"。 */
		function labelOf(view, sessionId, texts) {
			if (!view.enabled) return texts.disabled
			if (sessionId === null) return texts.noSession
			if (releasedOf(view, sessionId)) return texts.bypass
			if (!view.peak) return texts.off
			return view.heldCount > 0 ? texts.held(view.heldCount) : texts.peak
		}

		/** 点一下该发什么：没会话标识 → 只提示；已放行 → 撤销；高峰 → 放行本会话；平价 → 展开说明。 */
		function actionOf(view, sessionId) {
			if (sessionId === null) return 'no-session'
			if (releasedOf(view, sessionId)) return 'repause'
			if (view.peak) return 'resume'
			return 'toggle'
		}

		/** 悬停说明，与主文案同一套判定顺序。 */
		function titleOf(view, sessionId, texts) {
			if (!view.enabled) return texts.detail(view.windows.join(' / '))
			if (sessionId === null) return texts.titleNoSession
			if (releasedOf(view, sessionId)) {
				const mine = view.bypassSessions[sessionId]
				const until = mine !== undefined ? mine.wall : view.globalBypass !== null ? view.globalBypass.wall : ''
				return texts.titleBypass(view.wall, until)
			}
			if (!view.peak) return texts.titleOff(view.wall, view.nextWall)
			return view.heldCount > 0
				? texts.titleHeld(view.wall, view.nextWall, view.heldCount)
				: texts.titlePeak(view.wall, view.nextWall)
		}

		function Badge(props) {
			const texts = React.useMemo(pickTexts, [])
			const sessionId = sessionIdOf(props)
			const [state, setState] = React.useState(null)
			const [note, setNote] = React.useState('')
			const [busy, setBusy] = React.useState(false)
			const [pending, setPending] = React.useState(null)
			const [open, setOpen] = React.useState(false)
			const alive = React.useRef(true)

			const refresh = React.useCallback(async () => {
				try {
					const next = await fetchState()
					if (alive.current) setState(next)
				} catch {
					/* 宿主半边不在（未装 / 未启用 / 老版本）：静默降级，徽标不渲染 */
				}
			}, [])

			React.useEffect(() => {
				alive.current = true
				refresh()
				const timer = setInterval(refresh, POLL_MS)
				const onVisible = () => {
					if (document.visibilityState === 'visible') refresh()
				}
				document.addEventListener('visibilitychange', onVisible)
				return () => {
					alive.current = false
					clearInterval(timer)
					document.removeEventListener('visibilitychange', onVisible)
				}
			}, [refresh])

			React.useEffect(() => {
				if (note === '') return undefined
				const timer = setTimeout(() => setNote(''), 4000)
				return () => clearTimeout(timer)
			}, [note])

			if (state === null) return null

			const view = viewOf(state, texts)
			const tone = !view.enabled ? C_IDLE : view.peak ? C_PEAK : C_OFF
			const label = labelOf(view, sessionId, texts)
			const title = titleOf(view, sessionId, texts)

			const onClick = async () => {
				if (busy) return
				const action = actionOf(view, sessionId)
				if (action === 'no-session') {
					// 拿不到会话标识：宁可什么都不做，也绝不发空体触发全局放行
					setNote(texts.noSession)
					return
				}
				if (action === 'toggle') {
					setOpen((value) => !value)
					return
				}
				setBusy(true)
				setPending(action)
				try {
					const next = action === 'repause' ? await postRepause(sessionId) : await postResume(sessionId)
					if (alive.current) {
						if (next !== null && typeof next === 'object' && next.ok === true) setState(next)
						setNote(action === 'repause' ? texts.repaused : texts.done)
					}
				} catch {
					if (alive.current) setNote(texts.fail)
				} finally {
					if (alive.current) {
						setBusy(false)
						setPending(null)
					}
				}
			}

			const shown = note === '' ? label : busy ? (pending === 'repause' ? texts.repausing : texts.busy) : note

			return h(
				'div',
				{ className: 'dsh-pp-dock', style: { color: tone } },
				h('style', { key: 'css' }, CSS),
				h(
					'button',
					{
						key: 'pill',
						type: 'button',
						className: 'dsh-pp-pill',
						disabled: busy,
						onClick,
						title,
						'aria-label': `${label} — ${title}`,
						'aria-expanded': open,
						'data-peak': view.peak ? '1' : '0',
					},
					h('span', { key: 'dot', className: 'dsh-pp-dot' }),
					h('span', { key: 'label' }, shown),
				),
				open
					? h(
							'div',
							{ key: 'more', className: 'dsh-pp-more' },
							view.peak
								? texts.detail(view.windows.join(' / '))
								: texts.detailOff + '\n' + texts.detail(view.windows.join(' / ')),
						)
					: null,
			)
		}

		return {
			inject: ['slots'],
			apply(ctx) {
				ctx.slots.inject('conversation.composer.dock', () =>
					ctx.slots.register(
						{
							name: 'conversation.composer.dock',
							id: 'peak-pause',
							order: 20,
						},
						Badge,
					),
				)
			},
			/** 只给离线测试用（test\client.test.mjs）：纯决策函数，不碰 DOM / fetch / 时钟。 */
			__pure: { viewOf, releasedOf, labelOf, actionOf, titleOf },
		}
	},
})
