/**
 * 浏览器半边的离线契约测试：不需要真实浏览器 / React 运行时。
 *
 * ⚠️ 工作纪律：本文件只做「工厂能被加载 + 注册的目标正确 + 首帧安全」三件事，
 * 真实渲染与点击行为必须在 DSH 页面里验收（见 README「验收」）。
 * 反例 ❌：把这里改成渲染断言就自欺欺人（没有真实 React 模块表）。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = pathToFileURL(join(here, '..', 'client.js')).href
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

/** 极简 React 替身：只为让组件函数在「首帧无数据」路径上跑通。 */
const fakeReact = {
	createElement: (type, props, ...children) => ({ type, props, children }),
	useState: (initial) => [initial, () => {}],
	useEffect: () => {},
	useMemo: (factory) => factory(),
	useCallback: (fn) => fn,
	useRef: (value) => ({ current: value }),
}

let captured = null
globalThis.window = { __ModuleLoader__: { load: (spec) => (captured = spec) } }

await import(clientPath)
assert.ok(captured, 'client.js 未调用 window.__ModuleLoader__.load')
assert.equal(captured.id, 'dsh-peak-pause', '模块 id 必须是包名')

const factory = captured.factory
assert.equal(typeof factory, 'function', 'factory 必须是函数')

const mod = factory((id) => {
	if (id === 'react') return fakeReact
	throw new Error(`unexpected require: ${id}`)
})

assert.deepEqual(mod.inject, ['slots'], '客户端只依赖 slots 服务')
assert.equal(typeof mod.apply, 'function', 'apply 必须是函数')

const registered = []
const ctx = {
	slots: {
		inject: (name, run) => {
			assert.equal(name, 'conversation.composer.dock', '徽标必须挂在输入框上方的 dock slot')
			run()
		},
		register: (options, component) => {
			registered.push({ options, component })
			return () => {}
		},
	},
}
mod.apply(ctx)

assert.equal(registered.length, 1, 'apply 应恰好注册一个 UI 条目')
const [{ options, component }] = registered
assert.equal(options.name, 'conversation.composer.dock')
assert.equal(options.id, 'peak-pause', 'slot id 用于去重，必须是稳定值')
assert.ok(Number.isFinite(options.order), 'order 必须是数字')
assert.equal(typeof component, 'function', '注册的必须是组件')

// 首帧：state 为 null（还没拿到 /peak-pause/state）时不得抛错、不得渲染任何节点
const first = component({ sessionId: 's-1' })
assert.equal(first, null, '首帧无状态时应渲染 null')

// 源码卫生：不得读取宿主/第三方插件的 DOM 或样式
assert.equal(/document\.querySelector/.test(source), false, '禁止探测 DOM 选择器')
assert.equal(/localStorage|sessionStorage/.test(source), false, '禁止持久化判定结果')

console.log('CLIENT CONTRACT OK')
