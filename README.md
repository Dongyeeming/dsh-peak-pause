# dsh-peak-pause — 峰时暂停

> DeepSeek 高峰计价时段自动挂起每一步模型请求，平价时段一到自动接着跑。**不 cancel、不删消息**。
> 载体：DeepSeek Harness（DSH）插件包。宿主半边 + 浏览器半边各一个文件，零运行时依赖。

> 兼容性：**1.3.0 已在 DSH 0.4.0-rc.1 实测通过**（2026-12-30：峰时门控行为正常，无异常；宿主半边 `active`，新会话首轮放行正常）。
> 1.3.0 相对 1.2.1 只更新版本号、兼容性说明与变更记录，`index.js` / `client.js` 代码未改动。

## ⚠️ 工作纪律（先读这段，别跳）

Apply when：安装 / 升级 / 改这个包，或排查「峰时没停、平价没续、徽标不出现、点了没反应」。

1. **只拦「下一步」，不停轮次**。插件挂在 `agent/pre-step` 瀑布上，把这一步的模型请求挂起等到平价再放行；
   已经在跑的轮次、已产生的工具结果与对话历史原样保留。**任何时候都不调用 `agent.cancel()`**。
2. **判据必须回官网核对**：高峰 = 周一至周五 **09:00–12:00、14:00–18:00（北京时间）**，周末与法定节假日全天平价。
   唯一权威源 <https://api-docs.deepseek.com/quick_start/pricing>（官方原文按 UTC 书写：peak = 01:00–04:00 与 06:00–10:00 UTC，周一到周五，不含中国法定节假日）。
   **改窗口前先读官网**，不要凭印象改。表外年份自动退化为「只看工作日」。
3. **失败必须放行（fail-open）**：判定抛错就当非高峰。宁可多花点钱，也不能把会话焊死。
4. **改哪个文件要分清**：`index.js` 是宿主半边，改完**必须重启 DSH**；`client.js` 是浏览器半边（徽标），生产构建下同样要重载客户端模块。
5. **两个半边只有一处口径**：时段表只在 `index.js`，`client.js` 只读 `GET /peak-pause/state`。
   **禁止**在客户端再抄一份时段表（两份口径必然漂移）。
6. 客户端**不得**读取或修改第三方插件的 DOM / 样式 / 源码；徽标只注册在自己的 slot 上。

反例 ❌：用 `agent.cancel()` 停轮次再重放（工具会重复执行）；
❌ 在 `pre-step` 里无超时 `await` 且不挂 abort 监听（用户点停止也解不开）；
❌ 为了「看起来在工作」在客户端伪造峰谷判断。

## 它怎么工作

```
用户发消息
   │
   ├─ agent/pre-step ──► 峰时？ ──是──► 挂起（记住会话，最多 6 h）──┐
   │                                   │                          │
   │                               平价/放行/用户停止 ─────────────┘
   │                                   │
   └───────────────────────────────────┴──► 继续跑这一步（不重放、不 cancel）
```

- 每 15 s 检查一次；只要还有被挂起的会话且已进入平价，立刻全部放行。
- 挂起上限 `maxHoldMs`（默认 6 h）：超时自动放行，避免长期占着会话。
- 新会话首轮不拦（`graceNewSession`，默认开）：会话标题要等第一次主请求的 header 落日志后才生成，拦在第一步会让会话永远没标题、聊天区空白；所以全新会话先跑一轮（含标题），第二轮起才按高峰拦。想严格拦首轮就设 `false`。
- 用户点「停止」：这一条会话不再计入「被暂停」名单（`/state` 的 `stopped`），不会被当成在等。
- 环境不支持 `webServer` 时插件仍会做门控，只是没有状态路由（徽标不显示）。

## 安装

**方式一：Release 预打包（npm 不通的网络用这个）**

```bash
dsh plugin --profile desktop add https://github.com/Dongyeeming/dsh-peak-pause/releases/latest/download/dsh-peak-pause.tgz
```

**方式二：npm 包名**

```bash
dsh plugin --profile desktop add dsh-peak-pause
```

**方式三：本地源码目录（开发时）**

```bash
dsh plugin --profile desktop add file:"D:\path\to\dsh-peak-pause"
```

装完**重启 DSH**（宿主半边才会加载）。卸载：`dsh plugin --profile desktop remove dsh-peak-pause`。

> `dsh plugin` 把参数原样转发给 pnpm，所以 **tarball URL、本地路径、包名**三种 spec 都能装。
> npm 站点被墙/被拦时用方式一即可，功能与方式二完全一致。

> 本包自带 `cordis.patch.yml`（`dsh.bundle.patch`）与 `dsh.client` 声明，安装即装配，
> **不需要**手动改 profile 的 `cordis.patch.yml`，也不需要改任何其他插件的代码。

## 界面

输入框上方常驻一个徽标（slot `conversation.composer.dock`）：

| 状态 | 文案 | 颜色 | 点击 |
|---|---|---|---|
| 平价 | 平价 | 绿 `#16a34a` | 展开/收起时段说明 |
| 高峰、有会话在等 | 峰时·暂停 N | 红 `#ef4444` | **放行本会话**（到本峰段结束） |
| 高峰、没有会话在等 | 峰时·暂停 | 红 | 放行本会话（预放行） |
| 高峰、本会话已放行 | 峰时·放行 | 红 | **恢复暂停**（撤销本会话的放行） |
| 已关闭 | 已关闭 | 灰 | 展开说明 |

> 徽标是**单行**的（`white-space:nowrap` + `flex:0 0 auto`），侧边栏展开时不会被挤成竖排；
> 完整文案只放在 `title` 提示与展开详情里。

点击**只**调本插件自己的路由，**不发 prompt**：
- 高峰未放行 → `POST /peak-pause/resume {sessionId}`（只放本会话）；
- 已放行 → `POST /peak-pause/repause {sessionId}`（只撤本会话）。
- 拿不到当前会话标识时，徽标只显示「未识别会话」并**不发任何请求** —— 绝不能退化成「全部放行」。

## 配置

默认即可用。要改的话，在 profile 的 `cordis.patch.yml` 里给这一行加 `config`：

```yaml
- insert:
    - id: peak-pause
      name: dsh-peak-pause
      config:
        enabled: true
        windows:
          - { start: "09:00", end: "12:00" }
          - { start: "14:00", end: "18:00" }
        maxHoldMs: 21600000
        tickMs: 15000
        graceNewSession: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时完全放行，只保留状态路由 |
| `windows` | 两段 | `{start,end}` 数组，`HH:MM` 北京时间；空数组表示「没有高峰」 |
| `maxHoldMs` | `21600000`（6 h） | 单次挂起上限，超时放行 |
| `tickMs` | `15000` | 退峰检查间隔（毫秒） |
| `graceNewSession` | `true` | 全新会话（无标题、还没产出 assistant 消息）的**第一步放行**：对话标题依赖主请求 header 才会生成，拦在第一步会让会话永远没有标题、聊天区一片空白。第一轮跑完后再按高峰拦。 |
| `clock` | `null` | 仅测试用：注入固定时间 |

## HTTP 接口（宿主半边提供，同源）

### 谁能调这些接口

DSH 的 Web 服务跑在本机 `127.0.0.1`，**任何本机进程**都能连上来；浏览器里打开的**别的网站**也能向这个端口发跨站请求。所以路由做了三层校验：

| 层 | 规则 | 挡住什么 |
|---|---|---|
| 来源 | 带 `Origin` 的请求必须是回环地址（`127.0.0.1` / `localhost` / `::1`）或桌面壳 scheme（`dsh-app:` / `file:`）；`Origin: null` 且 `Sec-Fetch-Site: cross-site` 的沙箱请求拒绝；**不带 `Origin`** 视为本机进程 | 公网页面（含 iframe 沙箱）里发起的请求（浏览器对跨源请求强制写 `Origin`，页面脚本改不了） |
| Origin | 若带 `Origin`，主机名必须是 `127.0.0.1` / `localhost` / `::1` | 公网页面、内网别的机器 |
| 写令牌 | `POST` / `PATCH` 必须带 `x-peak-pause-token`，值取自 `GET /peak-pause/state` 的 `token` 字段（每次启动随机生成，不落盘） | 跨站页面（读不到响应体就没有令牌）、别的本机进程的误写 |

非浏览器客户端（curl / 脚本）不带 `Sec-Fetch-Site`，视为本机可信进程；但写操作仍要先取令牌：

```powershell
$s = Invoke-RestMethod http://127.0.0.1:<port>/peak-pause/state
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:<port>/peak-pause/force `
  -Headers @{ 'x-peak-pause-token' = $s.token } -ContentType 'application/json' -Body '{"minutes":5}'
```

**它挡不住什么（说清楚，别当安全感）**：本机上一个**愿意读进程内存或改代码**的程序。这不是插件的权限边界，而是操作系统级的；插件只能保证「浏览器里的第三方网站」和「顺手乱敲的本地脚本」不会误放行或误暂停。

| 方法 | 路径 | 语义 |
|---|---|---|
| `GET` | `/peak-pause/state` | 当前判定与挂起清单。字段：`ok,enabled,peak,reason,label,wall,nextChangeAt,nextChangeWall,nextChangePeak,windows,bypass,forced,held,stopped`；`bypass = {global,sessions,repaused}` |
| `POST` | `/peak-pause/resume` | `{sessionId}` **必填**：放行**这一条**会话（缺参 → 400，绝不放行全部） |
| `POST` | `/peak-pause/repause` | `{sessionId}` 撤销这一条的放行；`{all:true}` 撤销全部放行 |
| `POST` | `/peak-pause/resume-all` | `{confirm:"all"}` **必填**：显式确认后放行全部会话（缺 confirm → 400） |
| `POST` | `/peak-pause/force` | 调试：`{on?:true,minutes?:10}` 强制按高峰处理（纯内存，重启即失效） |

> 1.2.1 起 `/resume` 不再接受空体：「一次点击误放全部」的根因就是空体被当成全局放行。要放全部必须显式走 `/resume-all {"confirm":"all"}`。
> `/repause` 的会话会写入 `bypass.repaused`，在全局放行期间也优先生效（单条恢复暂停压过全局）。

`force` 是**测试通道**：真高峰一天只有 4 小时且限工作日，验「门 / 徽标 / 放行」不可能靠等到点。

`GET /peak-pause/state` 的响应另含 `token`（写令牌，见上节），浏览器半边拿到后自动带在 `POST` 上。

## 验收

1. `node test/internals.test.mjs` — 时段判定 / 节假日 / 边界 / 放行语义（离线）。
2. `node test/client.test.mjs` — 客户端工厂契约、注册的 slot、首帧安全（离线，不需要 React）。
3. 页面验收：`POST /peak-pause/force {"minutes":5}` → 徽标应立刻变红「峰时·暂停」；
   发一条消息应停住不耗 token；点徽标 → 消息继续；`POST /peak-pause/force {"on":false}` 恢复。
4. 双会话验收（1.2.1 回归，必须过）：开 A、B 两个会话各发一条 → 都停住；在 A 点徽标 → **只有 A 继续**，B 仍停住；再看 A 的徽标变成「峰时·放行」，再点一次 → A 回到「峰时·暂停」且新消息重新被拦。

## 已知边界

- **只覆盖模型请求**：文件读写、工具调用前的等待不在门控内（工具调用本身不产生模型账单）。
- **判定在本机**：客户端改系统时间/时区不影响判定（固定 UTC+8），但改本机时钟会影响。
- **不跨进程**：状态在内存里，多开 DSH 实例各自独立。
- **节假日表有截止年份**：表外年份退化为「只看工作日」，届时需补表。
- **挂起期间页面可以关**：门在宿主进程里，关页面不影响，重启 DSH 会丢失挂起状态（会话本身不丢）。

## 开发

```
index.js         宿主半边：判定 + pre-step 门控 + /peak-pause/* 路由
client.js        浏览器半边：输入框上方徽标（React.createElement，无构建步骤）
cordis.patch.yml profile 装配行
dsh.plugin.json  市场/清单元数据
locale/{zh,en}.json 市场展示文案
test/            两个离线测试（不进 npm 包）
```

改完 `node --check index.js && node --check client.js`，再跑两个测试；宿主半边改动需重启 DSH。

## 变更

- **1.3.0**：兼容性验证版。在 DSH 0.4.0-rc.1 上实测通过（峰时门控无异常；宿主半边 `active`；新会话首轮放行，兜底标题仍在 `request/header` 之后写入，grace 判据成立）。无代码改动，`index.js` / `client.js` 与 1.2.1 相同；仅升版本号并更新兼容性说明。
- **1.2.1**：修 1.2.0 徽标两个放行 bug —— ① 拿不到 `sessionId` 时不再发空体请求（空体会触发全局放行，一次点击放行所有会话）；`POST /resume` 缺 `sessionId` 现在直接 400，放全部必须显式 `POST /resume-all {"confirm":"all"}`。② 已放行的会话再点徽标 = `POST /repause` 撤销本会话放行（新增路由与 `bypass.repaused`），不再重复发 `/resume`。文案顺序改为 放行 → 挂起数 → 峰时，不再把「已放行」写成「峰时·暂停」。
- **1.2.0**：路由加来源校验 —— `Sec-Fetch-Site` 只放 `same-origin`/`none`、`Origin` 限本机回环、写操作要 `x-peak-pause-token`（启动时随机生成，经 `/state` 下发）；徽标自动带上令牌，旧用法不受影响。
- **1.0.1**：高峰色由洋红 `#eb2f96` 改为红 `#ef4444`；徽标强制单行（`white-space:nowrap` + `flex:0 0 auto`），侧边栏展开时不再竖排折字；文案缩短为「平价 / 峰时·暂停 N / 峰时·放行 / 已关闭」。
- **1.0.0**：首个公开版本。

## License

MIT
