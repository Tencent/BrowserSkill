# BrowserSkill 0.5.0 版本规划：Firefox 支持（用户确认重启的增强模式）

> 状态：草案 v2（已纳入开工前决策）· 基线：`main` `e380cbcc`（扩展 0.4.3）
> 目标浏览器：Firefox 153+（当前 ESR 153 与正式版），兼容 Developer Edition / Nightly
> 关联文档：`FIREFOX_COMPAT.md`（逐项能力兼容清单）

---

## 0. 开工前决策记录

| # | 决策点 | 结论 | 对设计的影响 |
|---|---|---|---|
| D1 | 版本拆分 | **一次交付**：0.5.0 同时包含 Firefox 适配层、纯扩展模式和增强模式 | 内部按 beta 分阶段发布（第 12 节） |
| D2 | 驱动层改造方式 | **CDP 兼容层**：在 Firefox 上实现现有的 `CdpRunner` 接口，把工具用到的约 100 个 CDP 方法翻译成 WebExtension API、content script 或 BiDi 调用；工具代码基本不改 | 第 4 节架构、第 4.2 节兼容层设计 |
| D3 | 发布渠道 / AMO 政策 | **已确认政策，结论见下方**：公开上架和自行分发都适用同一套政策；企业渠道（12 月 1 日起）规则更宽松，但只能通过企业策略安装 | evaluate 改为只能在增强模式下使用；不使用 `userScripts`；页面 hook 只注入 Agent 标签页；必须声明数据收集 |
| D4 | 最低 Firefox 版本 / ESR | **最低 153**，支持当前 ESR 153 | `strict_min_version = "153.0"`；ESR 153 进入测试矩阵和 CI（第 15 节） |
| D5 | 增强模式支持平台 | **macOS、Windows、Linux 全做**；遇到不兼容的环境（如 Snap / Flatpak 打包、权限不足）要明确提示原因 | 第 7.3 节平台检测与提示 |
| D6 | 谁发起增强确认 | **两者结合**：Agent 可以显式调用 `bsk browser enhance`；没调用时，daemon 收到需要增强的请求也会自动弹确认 | 第 2 节流程、第 6 节协议 |
| D7 | 增强模式下交互是否默认走可信输入 | **只有带 `--trusted` 才走 BiDi**；不带时，即使已在增强模式，也用合成事件 | 交互结果里返回 `input_fidelity`，让 Agent 判断是否需要 `--trusted` |
| D8 | 录屏 | **录屏一律触发增强**；用户拒绝时降级为截图轮询录制，并在结果里注明降级。**ESR 实测补充**：BiDi 录屏从 Firefox 154 才有（`destinationFolder` 从 158 起），因此 153 上不触发增强、直接截图轮询录制 | 第 3.2 节 |
| D9 | 多会话并发 | 多个增强请求**只重启一次**；确认框列出所有受影响的会话；“回到普通模式”**只在最后一个会话结束时**提示 | 第 7.5 节 |
| D10 | 对话框 / 控制台 hook 的注入范围 | **只注入 BrowserSkill 控制的标签页**（方案 B）；用户其他标签页不注入任何脚本 | 兼容层的 `Page.javascriptDialog*`、`Runtime.consoleAPICalled` 实现（第 15 节） |
| D11 | 协议兼容 | Firefox 扩展要求 daemon ≥ 0.5；旧版 Chrome 扩展连新 daemon 时行为不变 | 第 6 节 |

### D3 AMO 政策核对结论

来源：[Add-on Policies](https://extensionworkshop.com/documentation/publish/add-on-policies/)、[12 月 1 日生效的预览版](https://extensionworkshop.com/documentation/publish/add-on-policies-preview-2026-12/)、[企业扩展政策预览版](https://extensionworkshop.com/documentation/publish/add-on-policies-for-enterprise-preview-2026-12/)。

| 政策条款 | 对 BrowserSkill 的影响 | 处理方式 |
|---|---|---|
| 4.2 扩展必须自包含，**不得加载远程代码执行**（公开上架和自行分发都适用） | `tool.evaluate` 执行的是 Agent 下发的任意代码；不能在扩展里 eval。另外 Firefox MV3 扩展 CSP 本来也禁止 eval | **evaluate 改为增强模式能力**：由 daemon 通过 BiDi `script.evaluate` 在浏览器里执行，扩展不经手代码。工具内部用到的函数字符串改为打包进扩展的预编译函数（第 4.2 节） |
| 5 **`userScripts` 只允许用户脚本管理器使用** | 原计划用 `userScripts` 执行 evaluate，违规 | **不使用 `userScripts`** |
| 4.4 不得放宽网页的安全头（CSP 等） | debug 网络控制改写响应头时，不能删除或放宽 CSP | 改写响应头时保留安全相关的头；扩展自身页面的 CSP 不受此限制 |
| 1.1 “No Surprises”：不得意外修改网页内容，相关功能需要用户主动开启 | 往用户所有标签页注入对话框 / 控制台 hook 有违规风险 | D10 选定方案 B：只注入 BrowserSkill 控制的标签页 |
| 6 数据传输：发给原生程序的数据同样受管；Firefox 140+ 要在 manifest 声明数据收集 | BrowserSkill 会把页面内容、浏览活动发给本地 daemon 和 Agent | 声明 `data_collection_permissions`，必选项是 `websiteContent`、`websiteActivity`、`browsingActivity`，按功能再评估其他分类；安装时由 Firefox 内置的授权界面征得同意 |
| 3.1 必须提交可复现构建的源码 | WXT 构建产物需要源码审核 | 发布流程附源码包和构建说明 |
| 企业渠道（`admin_install_only: true`） | 不受第 4、5 条开发规范约束，但只能通过企业策略安装 | 0.5.0 发布公开版；企业版（可以带更多能力）作为后续选项 |

另外两点：Firefox 153 起，访问 `file://` 需要用户单独开启；AMO 会对“由 AI 远程控制浏览器”这类扩展做人工审核，建议提前准备审核说明，并在 M0 阶段就提交一个早期版本试审。

---

## 1. 版本目标

| 目标 | 说明 |
|---|---|
| **G1 Firefox 可用** | 用户在已打开的 Firefox 里安装扩展后，不重启、不改设置，就能使用纯扩展模式 |
| **G2 按需增强** | 调用需要增强的能力时（可信输入、设备模拟、录屏、evaluate 等），经用户确认后由 bsk 关闭 Firefox，带 `--remote-debugging-port` 重启，恢复标签页和会话，然后继续执行 |
| **G3 可回退** | 最后一个会话结束时提示“重启回普通模式”；用户正常重启浏览器后，自动回到纯扩展模式 |
| **G4 Chromium 零回归** | Chrome / Edge 的行为和性能不变。兼容层方案下工具代码基本不改，回归风险比重写小 |
| **G5 合规上架** | 通过 AMO 审核（第 0 节 D3） |

### 非目标

- 运行中开启 BiDi（`startAtRuntime`、Nightly 远程控制按钮、Experiment API）：留到 0.6。
- 纯扩展操作失败后自动升级为增强模式：0.5.0 只提供 `input_fidelity` 信息，由 Agent 判断。
- 通过修改快捷方式、包装启动器让 Firefox 每次都带参数启动。
- Firefox for Android。
- 企业渠道版本。

---

## 2. 用户体验流程

```text
① 安装扩展：Firefox 安装界面征得数据收集同意；首次运行检查站点权限，缺失时打开引导页授权；完成本地配对
        │
② 纯扩展模式：大部分能力直接可用；交互结果带 input_fidelity: "synthetic"
        │  需要增强的调用（click --trusted、emulate --dpr、video start、evaluate……）
        ▼
③ 两种入口（D6）：
   a. Agent 显式调用 `bsk browser enhance`（推荐，技能文档引导）
   b. Agent 直接调用增强能力 → daemon 自动发起确认，原调用返回 EnhancedModeRequired（data 里带 enhance_id）
        │
④ 确认窗口（扩展页面窗口）：
   • 触发的能力、受影响的所有会话（D9）
   • 浏览器将重启、标签页会自动恢复、请先保存表单
   • 增强模式下网站能识别自动化（navigator.webdriver=true）
   • 隐私设置导致的额外后果（例如“退出时清除 Cookie，重启后会登出所有网站”，见 7.2）
   • [确认重启]  [取消]       （2 分钟无响应视为取消）
        │ 确认                         │ 取消
        ▼                              ▼
⑤ bsk 自动：检测 → 写恢复设置 → 正常退出 → 带参数重启 → 读端口 → 独占 BiDi 会话     录屏：降级为截图轮询（D8）
        │                                                                      其他能力：返回 UserAborted
⑥ 扩展重连，会话、Agent Window、标签页 ID 自动恢复（7.4）
        │
⑦ Agent 用 `bsk browser enhance --wait` 等到完成，然后重试原调用（元素引用已失效，需要先重新 observe）
        │
⑧ 最后一个会话结束时提示：[重启回普通模式]  [保持增强模式]
```

**用户需要做的操作**：首次安装时同意数据收集和站点权限；每次增强点一次“确认重启”；macOS 第一次需要允许 bsk 控制 Firefox；页面有离开确认时自己处理。

---

## 3. 能力分层与路由

### 3.1 纯扩展模式（默认）

会话 / 窗口 / 标签页、导航与等待、read / extract / get_html、snapshot / observe、截图、网络监控与 mock、上传、下载（受限）、录制、求助、传输 / 鉴权 / 审计。点击、输入、悬停、滚轮、拖拽、对话框、控制台以合成事件或 hook 的方式**降级提供**。

### 3.2 增强能力（需要 BiDi，触发确认重启）

| 能力 | 触发条件 | BiDi 实现 | 用户拒绝时 |
|---|---|---|---|
| 可信输入 | `click/hover/press/drag/wheel/fill` 带 `--trusted`（Chrome 上忽略此参数，本来就是可信事件） | `input.performActions`（视口坐标） | 返回 `UserAborted` |
| 设备模拟 | `emulate` 的 `--device/--width/--height/--dpr/--mobile/--ua/--accept-language`（见 7.9） | `browsingContext.setViewport`、`emulation.setUserAgentOverride`、`emulation.setLocaleOverride` | 返回 `UserAborted` |
| 录屏 | `video start`（**仅 Firefox ≥ 154**；153 上不弹确认，直接走右列降级） | `browsingContext.startScreencast`（V7 已验证）：≥ 158 传 `destinationFolder`；154–157 不传，从返回的 `path` 取文件 | **降级**为 `tabs.captureTab` 轮询录制，结果里带 `degraded: true` |
| evaluate | `tool.evaluate`（AMO 政策不允许在扩展里执行，见 D3） | `script.evaluate` / `script.callFunction` | 返回 `UserAborted` |
| `beforeunload` 对话框 | 导航或关闭时遇到 | `browsingContext.handleUserPrompt` | 返回 `DialogPending`，附带说明 |
| 浏览器级控制台 | `console --include-browser` | 订阅 `log.entryAdded` | 只返回页面日志，带 `degraded: true` |
| 原生文件选择框 | `upload` 遇到页面自己打开的选择框 | `input.setFiles` | 返回 `UserAborted` |

进入增强模式后，只有上表能力和 `alert/confirm/prompt` 对话框（改用 BiDi 处理，不再 hook）走 BiDi，其余继续走内置接口。交互类只在带 `--trusted` 时走 BiDi（D7）。

### 3.3 功能与接口对照表

**路由规则**：纯扩展模式全部走“内置接口”；增强模式下只有标为 **BiDi** 的切换；BiDi 不可用时，**BiDi** 项返回 `EnhancedModeRequired`，**可选 BiDi** 项退回内置接口。

状态：✅ 完整　⚠️ 降级　❌ 不支持

#### 会话、窗口、标签页

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `session.start` / `start_tracked` / `request` / `tool.session_start` | `windows.create`、`tabs.*`、`tabGroups`、`sessions.setWindowValue/setTabValue`、`storage.session`、content script 遮罩 | ✅ | 内置 | — |
| `session.stop` / `stop_all` / `list` / `run_log` / `tool.session_stop` | `windows.remove`、`tabs.remove`、`windows.onRemoved`、`tabs.onDetached/onAttached` | ✅ | 内置 | — |
| `tool.window_resize` | `windows.update` | ✅ | 内置 | — |
| `tool.tab_list` / `tab_create` / `tab_close` / `tab_select` | `tabs.query/create/remove/update`、`windows.update({focused})` | ✅ | 内置 | — |
| `tool.tab_borrow` / `tab_return` | `tabs.move`、`windows.*`；确认 UI 用扩展页面窗口 | ✅ | 内置 | — |
| `browser.list` | daemon | ✅ | 内置 | — |

#### 导航与等待

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.navigate` | `tabs.update({url})`、`webNavigation.*`、`webRequest`（判断网络空闲） | ✅ | 内置 | — |
| `tool.navigate_back` / `navigate_forward` / `reload` | `tabs.goBack/goForward/reload` | ✅ | 内置 | — |
| `tool.wait_for_navigation` | `webNavigation.*` + `webRequest.*` | ✅ | 内置 | — |
| `tool.wait_for_element` / `wait_ms` | content script `MutationObserver` / 计时器 | ✅ | 内置 | — |
| 导航时的 `beforeunload` 对话框 | 无法处理 | ❌ | **BiDi** | `browsingContext.userPromptOpened` + `handleUserPrompt` |

#### 页面读取与感知

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.snapshot` / `tool.observe`（VOM） | 兼容层模拟 `Accessibility.getFullAXTree`、`DOMSnapshot.captureSnapshot`、`DOM.*`：content script 遍历 DOM、计算 role / name、`webNavigation.getAllFrames`、`runtime.getFrameId`、`openOrClosedShadowRoot` | ⚠️（无障碍信息自行计算） | 内置 | — |
| VOM 悬停感知 | 合成 `mouseover/mouseenter` | ⚠️ | 可选 BiDi | `input.performActions`（pointerMove） |
| `tool.read` / `extract` / `get_html` | content script | ✅ | 内置 | — |

#### 交互

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.click` / `hover` / `drag` / `wheel` | 合成 pointer / mouse / drag / wheel 事件（`wheel` 补 `scrollBy`） | ⚠️ `input_fidelity: synthetic` | 带 `--trusted` 走 **BiDi** | `input.performActions`（视口坐标） |
| `tool.fill` / `press` | 原生 value setter + `input/change`；`execCommand('insertText')`；合成 `KeyboardEvent`、`requestSubmit()` | ⚠️ | 带 `--trusted` 走 **BiDi** | `input.performActions`（key） |
| `tool.scroll_to` / `focus` / `blur` / `select` | `scrollIntoView`、`focus()/blur()`、`option.selected` + 事件 | ✅ | 内置 | — |
| `tool.upload`（页面上的文件输入框） | `input.files = dataTransfer.files` | ✅ | 内置 | — |
| `tool.upload`（页面自己打开的原生选择框） | 无可靠方案 | ⚠️ | **BiDi** | `input.fileDialogOpened` + `input.setFiles`（Firefox 160 实测可订阅） |
| `tool.cooperate` | 兼容层承接原有守卫逻辑 | ⚠️ | 跟随输入方式 | — |

#### 截图

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.screenshot` | `tabs.captureTab(tabId, {rect, scale})` | ✅ | 内置 | — |
| 后台标签页截图、任务预览 | `tabs.captureTab`（V8 实测后台标签页、最小化窗口都正确） | ✅ | 内置 | — |
| `tool.screenshot_full_page` | `tabs.captureTab` 整页 `rect`（V8 实测 6000 像素高正确） | ✅ | 内置 | — |
| `tool.screenshot_read` / `release` | 扩展缓存 | ✅ | 内置 | — |

#### 下载

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.download` | `downloads.*` | ✅ | 内置 | — |
| 捕获页面发起的下载 | `downloads.onCreated`（无 `onDeterminingFilename`） | ⚠️ | 内置 | — |

#### 对话框

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.dialog_status` / `accept` / `dismiss` | MAIN world hook，只注入受控标签页（D10） | ⚠️ | **BiDi** | `browsingContext.userPromptOpened/Closed`、`handleUserPrompt` |
| `beforeunload` | 无法处理 | ❌ | **BiDi** | 同上 |

#### 控制台、网络、调试

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.console`（页面日志） | MAIN world hook，只注入受控标签页（D10） | ⚠️ | 内置 | — |
| `tool.console --include-browser` | 无法获取 | ❌ | **BiDi** | `log.entryAdded` |
| `tool.network` | `webRequest.*` + `filterResponseData` | ✅ | 内置 | — |
| debug 网络控制 | blocking `webRequest`（Firefox 支持异步阻塞监听）+ `filterResponseData`；**不得删除 CSP 等安全头** | ⚠️ | 内置 | — |
| debug 观察器 / 性能 / 历史 | 打包进扩展的脚本 + `PerformanceObserver` + 扩展存储 | ✅ | 内置 | — |

#### 脚本执行与模拟

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.evaluate` | **不提供**（AMO 政策） | ❌ | **BiDi** | `script.evaluate` / `script.callFunction` |
| `tool.request_help` 完成条件 | content script 判断结构化条件（选择器、URL、文本） | ⚠️ | 内置 | — |
| `tool.emulate` | 见 7.9 | ❌ / ⚠️ | **BiDi** | `setViewport`、`emulation.*` |
| 后台执行（焦点模拟） | 无 | ❌ | ❌ | — |

#### 录制、视频、人机协作、传输

| 功能 | 内置接口 | 纯扩展 | 增强模式 | BiDi 接口 |
|---|---|---|---|---|
| `tool.record_*` | content script + `webNavigation` | ✅ | 内置 | — |
| `tool.video` | 用户拒绝增强时：`tabs.captureTab` 轮询 + 事件页编码 | ⚠️ | **BiDi** | `startScreencast`（V7）/ `captureScreenshot` 轮询 |
| `tool.operation_await` / `operation_cancel` | 扩展内实现 | ✅ | 内置 | — |
| `transfer.*` / `local_auth.*` / `audit.request` / `system.*` / `cancel` | 扩展到 daemon 的 WebSocket（显式 CSP、daemon 放行 `moz-extension://`） | ✅ | 内置 | — |

**汇总**

| 路由 | 功能 |
|---|---|
| 必须走 BiDi | `--trusted` 交互；evaluate；设备 / UA / 语言模拟；录屏（拒绝时可降级）；`beforeunload` 和增强模式下的全部对话框；浏览器级控制台；原生文件选择框 |
| 可选 BiDi | VOM 悬停感知 |
| 两种模式都不支持 | 触摸模拟、后台执行的焦点模拟 |
| 其余 | 全部用内置接口 |

---

## 4. 架构

```text
Agent / CLI / MCP
      │
   daemon (Rust, bsk)
   ├─ 现有：WS 服务、会话注册表、配对、审计、浏览器选择（--browser）
   ├─ 新增 firefox/   FirefoxController：定位实例与配置文件、隐私设置检测、退出、重启、user.js、重启日志
   ├─ 新增 bidi/      BidiClient：连接、独占会话、命令与事件、标签页 ↔ context 映射
   └─ 新增 enhance.rs EnhanceCoordinator：确认、重启、恢复的状态机；会话宽限期
      │                                         │
 Firefox 扩展（MV3）                     Firefox RemoteAgent（BiDi，仅增强模式）
 ├─ tools/            现有工具，基本不改，继续调用 CdpRunner.send(tabId, "Xxx.yyy")
 ├─ browser-driver/
 │   ├─ chromium-cdp.ts      Chrome：现有实现不变
 │   └─ firefox-cdp-shim/    Firefox：CDP 兼容层（实现 CdpRunner）
 │        ├─ 按 CDP 域划分的翻译器（Page / Runtime / DOM / Input / Network / Fetch / Emulation / …）
 │        ├─ 内置接口后端（browser.* / content script）
 │        └─ BiDi 后端（经 daemon 的 bidi.send / bidi.event）
 └─ 请求上下文：每次工具调用带上 trusted、session_id 等，兼容层据此选择后端
```

关键设计：

- **BiDi 连接放在 daemon**：扩展连接 BiDi 时带的 `moz-extension://` Origin 会被拒绝；Firefox 只允许一个 BiDi 会话；evaluate 放在 daemon 执行也满足 AMO 不得执行远程代码的要求。
- **兼容层只承诺“工具实际用到的 CDP 子集”**：以第 4.2 节的方法清单为准；未覆盖的方法返回 `Unsupported`，在测试中暴露。

### 4.1 代码结构与改动范围

**扩展并入现有的 `apps/extension`**，WXT 分别构建 `.output/chrome-mv3` 和 `.output/firefox-mv3`。

```text
apps/extension/
├─ wxt.config.ts                 改：manifest 按浏览器生成
│                                    Chrome：保留 debugger / offscreen
│                                    Firefox：webRequest、webRequestBlocking、gecko.id、
│                                             data_collection_permissions、显式 extension_pages CSP
├─ package.json                  改：dev:firefox / build:firefox / zip:firefox
└─ src/
   ├─ browser-driver/
   │  ├─ chromium-cdp.ts         不变
   │  └─ firefox-cdp-shim/       新：CDP 兼容层
   │     ├─ index.ts             实现 CdpRunner；按方法名分发
   │     ├─ domains/             page.ts、runtime.ts、dom.ts、input.ts、network.ts、fetch.ts、
   │     │                       emulation.ts、accessibility.ts、dom-snapshot.ts、target.ts、log.ts
   │     ├─ handles.ts           模拟 objectId / backendNodeId / executionContextId 句柄表
   │     ├─ function-registry.ts 预编译函数注册表（替代 functionDeclaration 字符串执行）
   │     └─ bidi-backend.ts      经 daemon 转发的 BiDi 调用
   ├─ content/firefox-agent.ts   新：Agent 标签页里的 content script（DOM 读取、合成输入、hook）
   ├─ tools/                     小改：函数字符串改为注册表键；交互结果加 input_fidelity
   ├─ session-manager/           改：sessions.setWindowValue/setTabValue 跨重启认领
   ├─ entrypoints/
   │  ├─ enhance-consent/        新：增强确认页
   │  ├─ onboarding/             新：权限引导页（Firefox）
   │  ├─ video-offscreen/        改：仅 Chrome 构建
   │  └─ background.ts           改：少量浏览器分支
   └─ transport/                 小改：握手字段
```

| 目录 | 改动内容 |
|---|---|
| `apps/extension` | 见上 |
| `packages/vom` | 保持 `backendNodeId` 字段不变（由兼容层模拟），无需改动；如果模拟成本过高再评估 |
| `packages/ui`、`packages/i18n` | 确认页、引导页、借用确认窗口的组件和文案 |
| `packages/dsh-plugin-browserskill` | 识别 `EnhancedModeRequired`，调用 `browser enhance --wait` |
| `crates/bsk-protocol` | 新方法、事件、错误码；协议版本号提升（第 6 节） |
| `crates/bsk-cli/src/daemon/ws.rs` | 放行 `moz-extension://<UUID>` |
| `crates/bsk-cli/src/daemon/firefox/`（新） | `locate.rs`、`privacy.rs`、`quit.rs`（含 Windows Restart Manager）、`launch.rs`、`user_js.rs`、`journal.rs` |
| `crates/bsk-cli/src/daemon/bidi/`（新） | `client.rs`、`session.rs`、`context_map.rs` |
| `crates/bsk-cli/src/daemon/enhance.rs`（新） | 状态机、会话宽限期 |
| `crates/bsk-cli/src/cli/` | `bsk browser enhance [--wait] / status / restore-normal`；交互命令加 `--trusted`；MCP 工具同步 |
| `crates/bsk-cli/skill/` | 增强模式、`input_fidelity`、`EnhancedModeRequired` 的处理说明 |
| `docs/`、`README*`、`AGENT_INSTALL.md` | `docs/firefox.md`；架构与安装说明 |
| `ci/`、发布 | Firefox CI；`web-ext sign` 与 AMO 源码包 |

### 4.2 CDP 兼容层设计

**翻译方式**

| CDP 域（扩展当前用到的方法） | 纯扩展模式的翻译 | 增强模式下 |
|---|---|---|
| `Page.navigate/reload/navigateToHistoryEntry/getNavigationHistory` | `tabs.update/reload/goBack/goForward`，历史记录用 `webNavigation` 自行维护 | 同左 |
| `Page.getFrameTree`、`Target.setAutoAttach/attachedToTarget` | `webNavigation.getAllFrames` 构造 frame 树和虚拟 target | 同左 |
| `Page.lifecycleEvent/frameNavigated/loadEventFired/…` 事件 | 由 `webNavigation.*` 合成 | 同左 |
| `Page.captureScreenshot`、`Page.getLayoutMetrics` | `tabs.captureTab`；content script 读取视口与滚动尺寸 | 后台 / 整页可选 BiDi |
| `Page.startScreencast` | 增强前不可用；拒绝增强或 Firefox < 154 时用 `captureTab` 轮询合成 `screencastFrame` | BiDi `startScreencast`（≥ 154） |
| `Page.javascriptDialogOpening/handleJavaScriptDialog` | MAIN world hook 合成事件（D10） | BiDi `userPromptOpened` / `handleUserPrompt` |
| `Page.setInterceptFileChooserDialog/fileChooserOpened` | 不支持 | BiDi `input.setFiles` |
| `Page.downloadWillBegin` | `downloads.onCreated` 合成 | 同左 |
| `Page.createIsolatedWorld`、`addScriptToEvaluateOnNewDocument` | content script 隔离环境；脚本必须来自预编译注册表 | 同左 |
| `Runtime.evaluate/callFunctionOn`（工具内部调用） | **预编译函数注册表**：构建时把工具里的函数声明抽取为打包函数，运行时按键调用；返回值按 `returnByValue` 序列化，对象用句柄表模拟 `objectId` | 同左 |
| `Runtime.evaluate`（`tool.evaluate` 的用户代码） | 不支持（AMO 政策） | BiDi `script.evaluate` |
| `Runtime.addBinding/bindingCalled` | content script 与页面通过 `CustomEvent` 桥接 | 同左 |
| `Runtime.consoleAPICalled/exceptionThrown`、`Log.entryAdded` | MAIN world hook（D10） | 浏览器级消息走 BiDi `log.entryAdded` |
| `DOM.resolveNode/describeNode/getBoxModel/getContentQuads/querySelector*/getOuterHTML/focus/scrollIntoViewIfNeeded/getNodeForLocation/getFrameOwner/setFileInputFiles` | content script 实现；`backendNodeId` / `nodeId` 由句柄表分配（每个 frame 一张，`WeakRef` 保存元素） | 同左 |
| `DOMSnapshot.captureSnapshot`、`Accessibility.getFullAXTree` | content script 生成**与 CDP 返回结构一致**的数据，role / name 自行计算 | 同左 |
| `Input.dispatchMouseEvent/dispatchKeyEvent/insertText/dispatchDragEvent/cancelDragging` | 按坐标 `elementFromPoint` 找到目标后派发合成事件 | 请求带 `trusted` 时走 BiDi `input.performActions` |
| `Network.*` 事件、`Network.getResponseBody` | `webRequest.*` 合成；响应体用 `filterResponseData` | 同左 |
| `Fetch.enable/requestPaused/continueRequest/fulfillRequest/failRequest` | blocking `webRequest`（异步监听）+ `filterResponseData` | 同左 |
| `Emulation.*` | 不支持 | BiDi `setViewport` / `emulation.*`（触摸、焦点模拟不支持） |
| `Browser.mutate` 等守卫相关 | 按原语义在兼容层实现 | 同左 |

**三个关键机制**

1. **预编译函数注册表**：Firefox MV3 扩展不能 eval，AMO 也不允许执行字符串代码。构建时扫描工具代码里传给 `Runtime.callFunctionOn/evaluate` 的函数声明，生成注册表模块打包进 content script；兼容层收到调用时，用函数源码的哈希查表执行。CI 增加检查：工具里出现未注册的函数字符串时构建失败。
   - **现状统计（V13 时用 TypeScript AST 扫描）**：共 54 处。36 处是字面量、常量或 `fn.toString()`，可直接入表；1 处是 `tool.evaluate` 的用户代码（只走 BiDi）；其余 17 处由函数生成或模板拼接，其中 `observe` 路径上的几处只拼了编译期常量（如 `MAX_FORM_ENRICH_CONTROLS`），生成结果固定，也能入表。
   - **真正把运行时数据拼进代码的约 10 处**：`debug/observer`、`debug/network-control` 拼 id，`click-overlay`、`interaction.ts` 的命中检测拼坐标，`snapshot-owner-sizes` 拼数量，另有 3 处以简写属性传入、需逐个确认。这些要改成"代码固定、数据走 `arguments`"，并加 lint 规则禁止在这类字符串里插值。这是工具代码唯一需要的改动。
   - `observe` 路径实际只执行 3 种页面代码，注册表首批规模很小。
2. **句柄表**：模拟 CDP 的 `objectId`、`backendNodeId`、`executionContextId`、对象组释放（`releaseObjectGroup`），保证 `packages/vom` 和工具代码不用改。
   - `backendNodeId` 必须在整个标签页内唯一：每个 frame 的 content script 分配本地 id，兼容层编码为"frame 序号 × 2²⁰ + 本地 id"。
   - **跨 frame 节点**：表单批量读取等代码会在父 frame 里通过 `contentDocument` 拿到同源子 frame 的元素，并要求深度序列化带回 `backendNodeId`。各 frame 的 content script 互相看不到对方的句柄表，所以父 frame 返回"所属 frame + 从文档根开始的子节点路径"，由兼容层到对应 frame 换成 id。生产实现用 Firefox 专有的 `runtime.getFrameId(window)` 确定所属 frame（原型里用 `window.frames` 路径映射代替）。
3. **请求上下文**：dispatcher 为每次请求创建的 runner 带上 `trusted`、`session_id`、`input_fidelity` 记录；兼容层据此选择后端，并在结果中回填 `input_fidelity: "synthetic" | "trusted"`。

---

## 5. 增强模式状态机

```text
     ┌──────────── 用户正常重启浏览器 / BiDi 断开且进程无启动参数 ─────────────┐
     ▼                                                                    │
[unavailable] ──enhance 请求──> [awaiting_consent] ──取消/超时──> [unavailable] (UserAborted)
     ▲  ▲                              │ 确认
     │  │                              ▼
     │  │                         [preflight]    隐私设置检测、平台检测；不支持 → [unavailable] (EnhanceUnsupported)
     │  │                              ▼
     │  │                         [preparing]    写 user.js 标记块、标签页清单、重启日志；进入会话宽限期
     │  │                              ▼
     │  │                         [quitting]     正常退出；被拦住或超时 → [rollback] (RestartBlocked)
     │  │                              ▼
     │  │                         [relaunching]  带参数启动；失败 → [rollback] (EnhanceFailed)
     │  │                              ▼
     │  │                         [connecting]   读端口、独占会话、映射 context；20 秒内 3 次失败 → [degraded]
     │  │                              ▼
     │  │                         [recovering]   扩展重连、认领窗口和标签页、补开缺失标签页
     │  │                              ▼
     │  └── restore_normal ──────  [enhanced]
     │
     └── [degraded]：浏览器已暴露 webdriver 标记但没有增强能力（连接失败，或 BiDi 会话被遗留占用，见 7.13）
                     → 弹窗“增强模式启动失败，是否重启回普通模式”
                     （默认是）→ 不带参数重启 → [unavailable] (EnhanceFailed)

[unexpected_enhanced]：扩展重连时发现 Firefox 带着启动参数在运行（Firefox 自己更新重启、崩溃重启等，见 7.6）
                     → daemon 连接并独占 BiDi 会话 → 扩展提示“浏览器仍处于增强模式” + [重启回普通模式]
```

- **重启日志**：每步落盘到 daemon 数据目录下的 `firefox-restart.json`；daemon 崩溃后重启时续做或回滚，确保清理 `user.js` 标记块。
- **rollback**：删除 `user.js` 标记块；Firefox 已退出时用原命令行重新启动。
- **会话宽限期**：从 `preparing` 到 `recovering` 结束（最长 180 秒），daemon 不因浏览器断开而清理会话（7.4）。

---

## 6. 协议变更（命名暂定）

| 类型 | 名称 | 说明 |
|---|---|---|
| 方法 | `browser.enhance` | 发起（或加入已有的）确认和重启流程，立即返回 `enhance_id`；参数 `capability`、`reason`、`session_id` |
| 方法 | `browser.enhance_await` | 等待指定 `enhance_id` 结束，`timeout_ms` 最大 180000（不复用 `operation_await`，它的上限是 60 秒，语义也不同） |
| 方法 | `browser.enhance_status` | 当前状态、BiDi 端口、进入增强模式的时间、受影响的会话 |
| 方法 | `browser.restore_normal` | 需要用户确认，不带参数重启 |
| 方法（扩展 → daemon） | `bidi.send` | 兼容层请求执行 BiDi 命令；daemon 校验目标 context 属于该会话的标签页后转发 |
| 事件（daemon → 扩展） | `bidi.event` | 按会话转发 BiDi 事件 |
| 事件 | `browser.enhance_progress` | 状态变化，供 CLI / MCP 展示 |
| 错误码 | `EnhancedModeRequired` | `data`：`capability`、`enhance_id`（daemon 自动发起时）、`hint` |
| 错误码 | `RestartBlocked` | 退出被拦住或超时 |
| 错误码 | `EnhanceUnsupported` | 环境不支持（如永久隐私浏览、Snap 沙箱限制），`data.reason` 说明原因 |
| 错误码 | `EnhanceFailed` | 重启或连接失败，已回滚 |
| 错误码 | 复用 `UserAborted` | 用户取消；`data.reason = "enhance_declined"` |
| 错误码 | 复用 `NotFound` | 重启后旧元素引用或截图缓存失效；`data.reason = "browser_restarted"` |
| 握手 | `system.handshake` 新字段 | `engine`、`enhanced`、`bidi_mode` |
| 版本 | 协议版本号提升 | Firefox 扩展要求 daemon ≥ 0.5（连接旧 daemon 时提示升级）；旧 Chrome 扩展连新 daemon 时，新字段可选、行为不变（D11） |

交互类工具结果新增 `input_fidelity: "synthetic" | "trusted"`（Firefox 才返回）。

CLI：`bsk browser enhance [--wait] [--timeout <s>]`、`bsk browser status`、`bsk browser restore-normal`；`click/hover/press/drag/wheel/fill` 新增 `--trusted`；多浏览器在线时沿用现有的 `--browser <instance_id-or-label>`。

---

## 7. 设计细节（补齐开工前识别的缺口）

### 7.1 定位 Firefox 实例与配置文件（原 G3）

1. 扩展连接时的 Origin 是 `moz-extension://<UUID>`。这个 UUID 记录在对应配置文件 `prefs.js` 的 `extensions.webextensions.uuids` 里，daemon 扫描 `profiles.ini` 列出的所有配置文件即可**精确定位**扩展所在的配置文件，多配置文件也能处理。
2. 根据配置文件找进程：macOS / Linux 用 `lsof <profile>/.parentlock`（Linux 的 `lock` 符号链接里也有 PID）；Windows 用 Restart Manager 的 `RmGetList` 查询哪个进程占用 `parent.lock`。**每次退出、检测之前都要重新查询**，不能缓存启动时拿到的进程号（Windows 的启动器进程会退出，Firefox 也可能在启动过程中自己重启）。
3. 读取进程的程序路径和完整命令行，用于原样重启；同一程序有多个实例时，只处理占用该配置文件的那个。
4. 平台检测（D5）：识别 Snap（`/snap/`）、Flatpak（`/app/`、`FLATPAK_ID`）、受管理设备（企业策略禁用 RemoteAgent，即 `remote.policy.disabled`），不支持时返回 `EnhanceUnsupported` 并说明原因。

### 7.2 重启前的隐私设置检测（原 G2）

daemon 读取 `prefs.js` 和 `user.js`，在确认框里提示，或者直接拒绝：

| 检测项 | 后果 | 处理 |
|---|---|---|
| `privacy.sanitize.sanitizeOnShutdown` + `privacy.clearOnShutdown(_v2).cookiesAndStorage` / `cookies` | 重启后登出所有网站 | 确认框显著警告 |
| `privacy.clearOnShutdown(_v2).history` / `sessions` 等 | 标签页无法恢复 | 确认框警告；改用标签页清单补开（7.3） |
| `browser.privatebrowsing.autostart=true`（永久隐私浏览） | 无法恢复任何状态 | 拒绝，返回 `EnhanceUnsupported` |
| 存在隐私窗口（扩展通过 `windows.getAll` 得知） | 隐私窗口不会被恢复 | 确认框列出 |
| `user.js` 已有内容（例如 arkenfox） | 可能覆盖我们的设置 | 标记块追加在文件末尾（后写的生效）；写入前备份 |

### 7.3 正常退出与标签页恢复（原 G1）

| 平台 | 退出方式 | 说明 |
|---|---|---|
| macOS | 按进程号调用 `NSRunningApplication.terminate`（不按应用名，避免误关其他 Firefox 实例） | 等同 Cmd+Q，完整保存会话（V6 实测 0.4–1.4 秒）。**禁止使用 SIGTERM**：实测会丢失部分或全部窗口。如果在用户机器上被系统拦截，返回 `EnhanceUnsupported` 并给出系统设置路径 |
| Windows | **首选 Restart Manager**：`RmStartSession` → `RmRegisterResources`（注册 `parent.lock`）→ `RmShutdown`（不强制） | 模拟系统重启的会话结束流程，Firefox 会完整保存会话；**不再使用逐个窗口发 `WM_CLOSE`**，那样只会保存最后一个窗口 |
| Linux | SIGTERM（待 V6 在 Linux 实测） | macOS 上 SIGTERM 会丢窗口，Linux 必须实测；如果同样丢失，改为依赖标签页清单补开，并在确认框提示 |

通用兜底：`preparing` 阶段扩展把所有窗口和标签页写成**标签页清单**（URL、固定状态、分组、所在窗口、激活状态），同时存到 `storage.local` 和 daemon。重启后比对会话恢复的结果，缺失的按清单补开（只恢复 URL，不含表单和历史）。

### 7.4 会话、标签页和引用跨重启（原 G5）

- **daemon 宽限期**：`EnhanceCoordinator` 在 `preparing` 时把该浏览器标记为 `restarting`；在此期间扩展断开不触发会话清理。宽限期结束仍未恢复的会话，按现有流程清理，并返回 `EnhanceFailed`。
- **窗口和标签页认领**：扩展在 `preparing` 时用 `sessions.setWindowValue` 和 `sessions.setTabValue` 写入 `session_id` 与旧 tab ID（随会话恢复一起保留）。重启后据此重建“旧 tab ID → 新 tab ID”映射并上报 daemon，daemon 对 Agent 继续使用旧 tab ID，保持对外稳定。
- **进行中的操作**：对话框操作、传输、录制、录屏、截图缓存统一以 `reason: "browser_restarting"` 结束：录制和录屏保存已有部分；传输由 CLI 重试；截图缓存 ID 失效。
- **元素引用**：重启后页面全部重新加载，旧引用（如 `@e45`）返回 `NotFound`（`reason: "browser_restarted"`）。技能文档要求 Agent 重新 observe。

### 7.5 并发与授权范围（D9）

- 同一浏览器同一时间只有一个 `enhance_id`；新的增强请求加入当前流程，共享结果。
- 确认框列出所有受影响的 BrowserSkill 会话（会话 ID、任务名、所属 Agent），以及“用户自己的标签页也会一起重启”。
- 任何一个会话的确认窗口点了确认，就代表整个浏览器的确认；取消则所有等待者都收到 `UserAborted`。
- 只有最后一个会话结束时才提示“重启回普通模式”；期间新开的会话直接进入增强模式。

### 7.6 Firefox 自己重启时沿用参数（原 G6）

Firefox 更新后重启、崩溃后重启、从 about:profiles 重启，都会沿用 `--remote-debugging-port`。处理方式：

- 扩展每次重连时，daemon 检查进程命令行是否带该参数，以及 `WebDriverBiDiServer.json` 里的端口是否真的在监听（V3 实测：正常退出后文件也会留下，不能凭文件判断）。
- 带参数但不在状态机流程中 → 进入 `unexpected_enhanced`：立即连接并独占 BiDi 会话（防止其他程序抢占），扩展提示用户，并提供“重启回普通模式”。

### 7.7 标签页 ↔ BiDi context 映射（原 G4）

- **输入不依赖元素映射**：兼容层先用 content script 算出目标的**顶层视口坐标**（含 frame 偏移），BiDi `input.performActions` 以视口为原点，只需要知道目标标签页对应哪个 context。
- **context 映射**：
  1. BiDi `browser.getClientWindows` 和扩展 `windows.get` 按窗口位置、尺寸、焦点状态匹配窗口；
  2. 窗口内用 `browsingContext.getTree({maxDepth:0})` 按 URL、标题匹配标签页；
  3. 仍有歧义时用**激活探针**：daemon 对候选 context 调用 `browsingContext.activate`，扩展观察 `tabs.onActivated` 是哪个标签页，得到确定映射（只在 Agent Window 内做，不影响用户窗口）。
- 映射按标签页缓存，标签页关闭或重启时失效；`bidi.send` 的会话归属校验依赖这个映射。

### 7.8 后台事件页与连接保活（原 G8）

Firefox MV3 的后台是事件页。V10 实测：**即使 WebSocket 一直连着，空闲 30 秒后事件页也会被挂起，连接随之断开**；收到消息会重置空闲计时。因此：

- daemon 每 20 秒（必须小于 30 秒）给扩展发一次心跳，这是保持连接的主要手段（实测 2 分钟无断开）。
- 扩展用 `alarms` 每 30 秒唤醒并检查连接，作为 daemon 心跳中断时的兜底（实测能唤醒后台并重连）。
- daemon 允许扩展短暂断开（≤ 10 秒）而不影响会话；未完成的请求在重连后按请求 ID 续上，或返回可重试的错误。

### 7.9 emulate 参数映射（原 G11）

| 现有参数 | Firefox 处理 |
|---|---|
| `--device <preset>` | 增强：应用预设里的视口、DPR、mobile、UA；预设里的触摸设置不支持，结果里给出 `warnings: ["touch_unsupported"]`，不报错 |
| `--width` / `--height` / `--dpr` / `--mobile` / `--no-mobile` | 增强：`browsingContext.setViewport({viewport, devicePixelRatio})`；mobile 通过 UA 和视口组合模拟 |
| `--ua` | 增强：`emulation.setUserAgentOverride` |
| `--accept-language` | 增强：`emulation.setLocaleOverride` + 请求头改写 |
| `--touch` / `--no-touch` / `--max-touch-points` | 两种模式都不支持，返回 `Unsupported` |

`tool.window_resize` 仍用 `windows.update`，不触发增强。原草案中的 `--strict`、`--allow-enhance` 参数取消，增强一律由“功能本身需要”或 `--trusted` 决定。

### 7.10 权限与数据收集授权（原 G9）

- `userScripts` 不再使用（AMO 政策）。
- `data_collection_permissions` 在安装时由 Firefox 征得同意（D3）。
- 站点权限 `<all_urls>`：后台启动时用 `permissions.contains` 检查；缺失或被收回时打开引导页，用户点击按钮后调用 `permissions.request`（必须由用户手势触发）。
- `file://` 访问（Firefox 153+ 需要单独开启）：只在 Agent 需要打开本地文件时引导用户开启，不默认要求。

### 7.11 质量基线（原 G12）

用 `evals/browser` 评测集，以 Chrome 为基准：

| 模式 | 目标 |
|---|---|
| Firefox 纯扩展模式 | 通过率 ≥ Chrome 的 85% |
| Firefox 增强模式（`--trusted`） | 通过率 ≥ Chrome 的 95% |
| 性能 | observe / snapshot 的 P50 耗时 ≤ Chrome 的 1.5 倍 |

### 7.12 多浏览器同时在线（原 G13）

沿用现有选择逻辑：多个浏览器在线时，需要 `--browser <instance_id-or-label>`。`browser.enhance` 只能作用于 Firefox 实例，对 Chrome 调用返回 `Unsupported`。`bsk browsers` 输出增加 `engine` 和 `enhanced` 列。

### 7.13 BiDi 会话生命周期（V4 实测后新增）

Firefox 只允许一个 BiDi 会话。V4 实测加源码确认：**只有在建会话的那条连接上发 `session.end` 才会结束会话；连接直接断开时会话会一直留着**，会话位被占用，任何新连接都无法再建会话。纯 BiDi 会话也没有凭会话 ID 重新连回的入口。在 Firefox 重启之前，这个会话位一直不可用。

设计因此调整为：

- **长连接**：daemon 在整个增强期间只保持一条 BiDi 连接，不做“断开再重连”。
- **所有正常退出路径都先 `session.end`**：daemon 停止、自动更新、`restore_normal` 之前、回到普通模式之前都要先结束会话；daemon 收到退出信号时同样执行。
- **daemon 崩溃后的恢复**：daemon 重启后发现 Firefox 处于增强模式、但建会话返回 `session not created`，就判定会话被遗留占用，进入 `degraded`（原因 `bidi_session_orphaned`），提示用户“需要重启浏览器才能恢复增强模式”，确认后走正常的重启流程（可以选择回到普通模式或重新进入增强模式）。
- **安全上的副作用是好的**：会话被遗留占用时，其他本地程序同样无法建会话，不会被抢占。
- **自动化测试**：V4 作为回归检查保留（`scripts/firefox/m0.mjs --only V4`），Firefox 改变这一行为时能及时发现。

---

## 8. 工作项

### 8.1 平台与兼容层

| ID | 工作项 | 组件 |
|---|---|---|
| P-01 | WXT Firefox 构建：`gecko.id`、`strict_min_version: "153.0"`、`background.scripts`、`data_collection_permissions`、显式 `extension_pages` CSP | 扩展 |
| P-02 | daemon 放行 `moz-extension://<UUID>`；握手识别 Firefox；协议版本号提升 | daemon / 协议 |
| P-03 | 借用确认、升级提示改用扩展页面窗口（Firefox 不支持通知按钮） | 扩展 |
| P-04 | 视频编码从 offscreen 改到事件页（Firefox 构建） | 扩展 |
| P-05 | 权限引导页（7.10） | 扩展 |
| P-06 | AMO：源码包、构建说明、审核说明；M0 试审 | 发布 |
| S-01 | 兼容层框架：`CdpRunner` 实现、按方法分发、事件总线、请求上下文 | 扩展 |
| S-02 | 预编译函数注册表 + CI 检查 | 扩展 / 构建 |
| S-03 | 句柄表（`objectId`、`backendNodeId`、`executionContextId`、对象组） | 扩展 |
| S-04 | `Page` / `Target` / `webNavigation` 合成（导航、frame 树、生命周期） | 扩展 |
| S-05 | `DOM` 与几何 | 扩展 |
| S-06 | `Accessibility.getFullAXTree` / `DOMSnapshot.captureSnapshot` 模拟 | 扩展 |
| S-07 | `Input` 合成事件（`input_fidelity`） | 扩展 |
| S-08 | `Network` / `Fetch`（`webRequest` + `filterResponseData`） | 扩展 |
| S-09 | 对话框与控制台 hook：受控标签页按需注入、归还时恢复、漏拦截识别（第 15 节 D10） | 扩展 |
| S-10 | 截图（`captureTab`）、下载、录屏降级 | 扩展 |

### 8.2 增强模式

| ID | 工作项 | 组件 |
|---|---|---|
| R-01 | 实例与配置文件定位、平台检测（7.1） | daemon |
| R-02 | 隐私设置检测（7.2） | daemon |
| R-03 | `user.js` 标记块：写入前备份；`resume_session_once` 重启成功后删除；`remote.prefs.recommended=false` 在增强期间保留，回到普通模式或回滚时随整个标记块删除 | daemon |
| R-04 | 三个平台的正常退出（7.3，含 Restart Manager） | daemon |
| R-05 | 脱离父进程的重启 | daemon |
| R-06 | `BidiClient`：读端口并探测、独占会话、长连接、所有退出路径先 `session.end`、遗留会话识别（7.13） | daemon |
| R-07 | context 映射与激活探针（7.7） | daemon / 扩展 |
| R-08 | 会话宽限期、窗口和标签页认领、tab ID 映射、标签页清单补开（7.3、7.4） | daemon / 扩展 |
| R-09 | `EnhanceCoordinator` 状态机、重启日志、`degraded` / `unexpected_enhanced`（第 5 节、7.6） | daemon |
| R-10 | 确认页（D9 列出受影响会话、隐私后果、超时取消） | 扩展 |
| R-11 | 兼容层 BiDi 后端（`bidi.send` / `bidi.event`）与路由 | 扩展 / daemon |
| R-12 | 回到普通模式与最后会话结束提示 | 扩展 / daemon |
| R-13 | 协议、CLI、MCP（第 6 节） | 协议 / CLI |
| R-14 | 审计：确认、取消、重启、回滚、unexpected_enhanced | daemon |
| R-15 | 事件页保活与重连（7.8） | 扩展 / daemon |
| R-16 | 技能文档与 `docs/firefox.md` | docs |

---

## 9. 安全与合规

| 风险 | 对策 |
|---|---|
| 增强模式下 `navigator.webdriver=true` | 确认框告知；最后会话结束提示回到普通模式；不做静默重启 |
| BiDi 端口无鉴权 | 端口随机；daemon 立即独占唯一会话并保持长连接；`unexpected_enhanced` 时同样先占用。连接意外断开后会话不会释放（7.13），其他程序也无法抢占 |
| 推荐设置关闭安全保护 | `remote.prefs.recommended=false`（V2 验证）；不生效时写进确认框 |
| 重启导致数据丢失 | 只做正常退出；隐私设置检测；会话恢复 + 标签页清单兜底；遇离开确认中止 |
| 重启错误的配置文件 | 用 Origin UUID 精确定位（7.1） |
| AMO 合规 | 不执行远程代码（evaluate 走 BiDi）；不用 `userScripts`；不放宽网页 CSP；只往受控标签页注入脚本；声明数据收集 |
| 每次重启都需同意 | 不提供“总是允许” |

---

## 10. 测试计划

| 层级 | 内容 |
|---|---|
| 单元 | 兼容层逐方法翻译；函数注册表覆盖检查；句柄表；状态机与回滚；`user.js` 幂等；`profiles.ini` / `prefs.js` 解析；隐私设置检测；Origin 校验 |
| 集成（daemon + 真实 Firefox） | 临时配置文件上的完整重启流程；`beforeunload` 拦截回滚；daemon 中途崩溃续做；BiDi 断线重连；独占会话；激活探针；`unexpected_enhanced` |
| 端到端 | `evals/browser` 纯扩展与增强两种模式；`click --trusted` 全流程；取消、降级录屏；多会话并发只重启一次；`restore-normal` 后 `navigator.webdriver=false` |
| 平台矩阵 | macOS（Apple Silicon / Intel）、Windows 11、Ubuntu（deb / tar，Snap / Flatpak 验证提示）× Firefox ESR 153 / 正式版 / Developer Edition / Nightly |
| Chromium 回归 | 全量测试通过；性能误差 ≤ 5% |
| CI | Linux + Firefox 任务（含重启集成测试）；macOS / Windows 每晚执行 |

---

## 11. 验收标准

1. 在已打开的 Firefox 里安装扩展，不重启、不改设置即可使用纯扩展模式，`evals/browser` 通过率达到 7.11 的目标。
2. 调用增强能力：用户点一次确认后 60 秒内完成重启，标签页、BrowserSkill 会话、对外 tab ID 全部恢复，Agent 重新 observe 后重试成功。
3. 取消、退出被拦住、重启失败、daemon 中途崩溃、BiDi 连接失败（degraded）五种情况：浏览器最终可用，`user.js` 无残留，Agent 收到明确的错误码。
4. 回到普通模式后 `navigator.webdriver=false`，远程控制标记消失；Firefox 自己沿用参数重启时能被识别并提示。
5. Chromium 全量测试通过、性能无退化。
6. AMO 审核通过。
7. 文档覆盖增强模式的说明、风险、隐私影响和常见问题。

---

## 12. 里程碑与排期（2 名全职开发：A 负责扩展 / TypeScript，B 负责 daemon / Rust）

| 里程碑 | A（扩展） | B（daemon） | 周期 |
|---|---|---|---|
| **M0 验证** | V5、V8、V10、V12、V14，兼容层原型（S-01 + 一个工具跑通） | V1–V4、V6、V9、V11、V13；AMO 试审材料 | 第 1–2 周 |
| **M1 基础** | P-01、P-03 ~ P-05、S-01 ~ S-03 | P-02、R-01 ~ R-03、R-06 | 第 3–5 周 |
| **M2 纯扩展** | S-04 ~ S-10 | R-04、R-05、R-07、R-09 | 第 6–10 周 |
| **beta.1** | 纯扩展模式发布 | — | 第 10 周末 |
| **M3 增强模式** | R-08（扩展侧）、R-10 ~ R-12、R-15 | R-08（daemon 侧）、R-11（daemon 侧）、R-13、R-14 | 第 11–13 周 |
| **beta.2** | 加上增强模式 | — | 第 13 周末 |
| **M4 加固发布** | 平台矩阵、evals 调优、R-16、AMO 正式审核 | 同左 | 第 14–15 周 |
| **0.5.0** | | | **约 15 周** |

---

## 13. M0 验证清单

| # | 验证项 | 通过标准 | 不通过时的预案 |
|---|---|---|---|
| V1 | `resume_session_once` + 正常退出 + 带参数重启 | 全部窗口和标签页恢复 | 依赖标签页清单补开 |
| V2 | `remote.prefs.recommended=false` 在启动参数模式下生效 | 安全浏览、弹窗拦截、更新设置保持原值 | 写进确认框 |
| V3 | `WebDriverBiDiServer.json` 格式与写入时机 | 稳定读到端口 | 固定端口 + 探测 |
| V4 | 独占会话后第二个客户端被拒 | 返回 `SessionNotCreatedError` | 文档说明 |
| V5 | `sessions.setWindowValue/setTabValue` 跨重启保留 | 重启后能读到 | 用标签页清单 + URL 匹配 |
| V6 | 三平台正常退出（含 Linux SIGTERM） | 完整保存会话、无崩溃恢复页 | 标签页清单补开 |
| V7 | `browsingContext.startScreencast` 输出 | 能编码成视频 | `captureScreenshot` 轮询 |
| V8 | `tabs.captureTab` 后台 / 整页 | 内容正确 | 标记为可选 BiDi |
| V9 | 激活探针与 context 映射 | 映射准确、不影响用户窗口 | 改为 URL + 顺序启发式 |
| V10 | 事件页在有 WebSocket 时是否被挂起 | 明确挂起条件 | 按 7.8 保活 |
| V11 | Windows Restart Manager 退出 Firefox | 完整保存会话 | 标签页清单补开 |
| V12 | Firefox ESR 153 上所需扩展 API 和 BiDi 命令都可用：`tabGroups`、`captureTab`、`filterResponseData`、`sessions.*`、`runtime.getFrameId`、`injectImmediately`、`data_collection_permissions` | 全部可用 | 缺失的接口做特性检测 + 降级；必需接口缺失时再讨论提高最低版本 |
| V13 | 兼容层原型：一个完整工具（如 `observe`）在 Firefox 上跑通 | 结果与 Chrome 结构一致 | 重新评估 D2 |
| V14 | 受控标签页按需注入（`injectImmediately`）能否早于页面脚本拦截对话框 | 常见页面不漏拦截 | 不改变注入范围；漏拦截按 `dialog_before_hook` 处理并引导增强模式，写进已知限制 |
| V15 | 用扩展 Origin 的 UUID 定位配置文件，用配置文件锁定位进程（7.1） | UUID 与 `prefs.js` 一致；锁的持有者就是该 Firefox 进程 | 退回按程序路径和命令行匹配 |

测试脚本：`scripts/firefox/m0.mjs`（零依赖；全部在临时配置文件上运行，按进程号退出，不碰用户自己的 Firefox）。用法见文件头注释，`--list` 列出检查项，`--firefox <路径>` 指定被测 Firefox（例如 ESR 153）。

### 13.1 实测结果（macOS 15 / Apple Silicon，Firefox 160.0.1 正式版，2026-11-18）

| # | 结果 | 实测 | 对设计的影响 |
|---|---|---|---|
| V1 | ✅ | 两个窗口、固定标签、两个标签组全部恢复，无崩溃恢复页 | — |
| V2 | ✅ | `remote.prefs.recommended=false` 时 0 个设置变化；不加时 111 个变化（安全浏览、弹窗拦截、扩展更新、崩溃恢复等被关闭） | 确认框不必再提这一条，但标记块里必须带这个设置 |
| V3 | ✅ | 启动后约 0.75 秒写出，`ws_host` 为 `127.0.0.1`；**正常退出后文件仍留在配置文件里** | 文件存在不代表 BiDi 在运行，必须探测端口（7.6） |
| V4 | ⚠️ | 第二个客户端被拒；主动 `session.end` 后 2 毫秒内可重新建会话；**连接直接断开时会话不会结束，30 秒后仍被占用，也无法凭会话 ID 重新连回** | **重大设计修改**，见 7.13 |
| V5 | ✅ | 标签页和窗口的值 5/5、2/2 保留；临时扩展重装后 UUID 不变 | 正式签名版仍需复测 |
| V6（macOS） | ✅ / ❌ | 按进程号发 `NSRunningApplication.terminate`：0.4–1.4 秒退出，完整恢复，未出现授权弹窗；**SIGTERM：两轮分别丢失 1/2、2/2 个窗口**；菜单退出路径：完整恢复 | macOS 只用 `terminate`，禁用 SIGTERM（7.3）；Linux 的 SIGTERM 仍待实测 |
| V7 | ✅ | 前台标签页 3 秒录出 52 KB webm；后台标签页只有 8.5 KB（基本是静止画面） | 录屏前先激活目标标签页 |
| V8 | ✅ | 后台标签页、最小化窗口截图内容正确；900×6000 整页截图逐段颜色正确 | 后台 / 整页截图不需要 BiDi，3.3 表改为内置接口 |
| V9 | ✅ | 5 个 URL、标题完全相同的标签页全部映射正确，窗口几何匹配 2/2，用户焦点未改变 | — |
| V10 | ✅ | **即使 WebSocket 一直连着，事件页仍在空闲 30 秒后被挂起**；每 20 秒心跳可保持连接；alarms 唤醒后台并重连成功 | 心跳是必需的（7.8） |
| V11 | 待测 | 需在 Windows 上运行 | — |
| V12（160） | ✅ | 30 个扩展 API、18 个 BiDi 命令都在；`injectImmediately`、`data_collection_permissions` 可用；临时安装时站点权限默认授予；`input.fileDialogOpened` 可订阅 | 原生文件选择框在增强模式下有了方案；ESR 153 结果见下方 |
| V13 | ✅（V13a + V13b） | 不改动的真实 `handleObserve` 分别接 Chrome CDP（基准）和 Firefox 兼容层。V13a（BiDi 沙箱替身）：11 个测试页中 8 页逐字节一致。V13b（纯扩展模式：真实 content script、注册表、无 eval、无 Remote Agent）：**19 个本地页面（含 8 个 `evals` fixture）逐字节一致**；example.com 逐字节一致；GitHub、MDN 的可操作引用 **100%** 一致，维基百科 96.7%、HN 87.5%（剩余差异主要是网站内容随时间和投放变化）；0 个不支持的方法。详见下方 V13a、V13b 小节 | **D2 维持**；纯扩展模式下 `observe` 可行 |
| V14 | ⚠️ | 方案 B：页面 `<head>` 解析阶段同步触发的弹窗、`setTimeout(0)`、iframe 内联脚本、`<head>` 里的日志 **0/5**；`<body>` 开始之后触发的全部 **5/5**；注入耗时 2–11 毫秒。对照组方案 A 全部 5/5 | 已知限制写得更准确（第 15 节 D10），不改变注入范围 |
| V15 | ✅ | `lsof .parentlock` 得到的进程号就是启动的进程；`prefs.js` 的 UUID 与扩展 Origin 一致 | — |

另外两点实测发现：BiDi 不能在 `about:` 特权页面里执行脚本（需要 `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS`，我们不会设置），所以 `evaluate` 遇到这类页面要返回 `Unsupported`；`navigator.webdriver` 在增强模式下为 `true`，与设计一致。

#### ESR 153.7.0esr 全量结果（同一台机器，2026-11-18）

与 160 相同的项：V1（terminate、菜单退出完整恢复；SIGTERM 同样丢窗口）、V3、V4（同样的会话孤立问题）、V5、V6、V8、V9、V10、V14（同样的 `<head>` 阶段漏捕）、V15。差异如下：

| # | 结果 | 实测 | 对设计的影响 |
|---|---|---|---|
| V2 | ✅ | `recommended=false` 时 0 个设置变化，默认增强模式变化 100 个。第一次跑出 7 个"变化"，全是后台服务按时间写入的时间戳和远程配置状态（`app.update.lastUpdateTime.*`、`browser.topsites.contile.*`、`nimbus.*` 等），检查脚本已把它们归为噪声 | — |
| V12（153） | ⚠️ | 扩展 API 全部可用；BiDi 只缺 **`browsingContext.startScreencast/stopScreencast`**（Firefox 154 加入，`destinationFolder` 158 加入） | D8 按版本分档（第 0 节、3.2 节）；D4 不变 |
| V7（153） | ⚠️ | 同上原因无法录屏 | 153 上录屏只能截图轮询 |

#### V13a 兼容层原型（`observe`）

代码在 `apps/extension/src/browser-driver/firefox-cdp-shim/`：

- `page-runtime.ts` 是每个 frame 一份的页面侧运行时，负责生成 DOMSnapshot 和 AX 树、维护句柄表、执行页面代码；
- `shim.ts` 是实现 `CdpRunner` 的兼容层；
- 测试是 `__tests__/observe-parity.browser.test.ts`，需设置环境变量 `BSK_CLICK_CHROME` / `BSK_FIREFOX` 才会运行。

做法：

- 工具代码完全不改，直接调用真实的 `handleObserve`。
- Chrome 一侧用 CDP 录下基准结果。
- Firefox 一侧，兼容层把 CDP 调用翻译成页面运行时的操作。原型用 BiDi 沙箱当 content script 的替身：两者都是 Xray 隔离环境。
- AX 树的 role 和名称在页面里计算，名称算法用 `dom-accessibility-api`，结构规则对照 Chrome 的输出补齐，包括：`labelFor` 忽略、模态弹窗剪枝、`::marker`、`tbody` 忽略、`contenteditable`、`combobox` 默认 `hasPopup` 等。

| 页面 | 覆盖内容 | 结果 |
|---|---|---|
| form、nav、frame、overlay、modal、scroll、scrolled、stack | 表单状态、标签、单选/复选、下拉、列表、折叠、`aria-hidden`、同源 iframe、全屏遮罩、原生 `showModal`、长页面、页面已滚动、sticky / fixed / `z-index` / `transform` / `opacity` / `pointer-events` | 逐字节一致 |
| widgets | 标签页、菜单按钮、开关、三态复选框、ARIA combobox、滑块、SVG 图标按钮、可编辑区、表格 | 引用全部一致；`main` 名称和表格 `row` 名称有细微差异（非交互节点） |
| shadow | 开放 / 封闭 Shadow DOM、slot | 开放部分一致；**封闭 Shadow DOM 的按钮缺失**：BiDi 沙箱没有 `openOrClosedShadowRoot`（已实测），真实 content script 有，V13b 复测 |
| xorigin | 跨站 iframe + 嵌套 iframe | 兼容层拿到了跨站 frame 和其中的嵌套 frame（Chrome 基准一侧的测试 runner 没接 OOPIF，所以缺这部分）；同源部分一致 |

基础 `observe` 实际只调用 13 个 CDP 方法，比静态扫描出的 23 个少：

- 核心是 `DOMSnapshot.captureSnapshot`、`Accessibility.getFullAXTree`；
- 框架和布局：`Page.getFrameTree`、`Page.getLayoutMetrics`、`DOM.getBoxModel`；
- 文档身份校验：`Page.createIsolatedWorld` + `Runtime.evaluate`；
- 节点读取：`DOM.resolveNode` + `Runtime.callFunctionOn`；
- 以及 enable / release 类调用。

悬停探测和视觉层用到的其余方法，留到 V13b。

#### V13b 纯扩展模式（真实 content script，2026-11-18，Firefox 160.0.1）

测试页面：

- 本地 11 个测试页，加上 `evals/browser/fixtures` 的 8 个页面；
- 5 个公开网站：example.com、维基百科 Firefox 词条、Hacker News、MDN `<dialog>`、GitHub `mozilla-firefox/firefox`。

做法：

- 临时 profile 中安装测试扩展，不开启 Remote Agent。
- `scripting.executeScript({allFrames:true, files})` 注入 content script，再用 `tabs.sendMessage(…, {frameId})` 调用页面运行时。
- frame 树来自 `webNavigation.getAllFrames`；父子顺序通过 content script 里的 `runtime.getFrameId(window.frames[i])` 得到。
- 页面代码走注册表。注册表由 Chrome 一侧录下的源码在构建时生成为普通代码打包进 `content.js`，全程没有 eval。
- 测试 profile 的语言固定为 en-US，与 Chrome 基准一致。example.com 会按 `Accept-Language` 调整段落顺序。

| 页面 | 可操作引用（Chrome / Firefox / 完全一致） | 说明 |
|---|---|---|
| 本地 19 页 | 全部一致 | **逐字节一致**，包括封闭 Shadow DOM：真实 content script 有 `openOrClosedShadowRoot`，V13a 的缺口已消除 |
| xorigin | — | 兼容层比 Chrome 基准多出跨站 frame（基准 runner 没接 OOPIF） |
| example.com | 1 / 1 / 1 | 逐字节一致 |
| GitHub | 357 / 357 / 357 | 剩余差异：几处上下文字段、3 个标题、提交时间 |
| MDN | 555 / 556 / 555 | 剩余差异：Chrome 把 shadow root 里 `<style>` 的 CSS 文本计入了上下文（Chrome 自身的瑕疵）；Firefox 多出一个晚加载的反馈组件 |
| 维基百科 | 2569 / 2538 / 2484 | Chrome 一侧有捐款横幅（18 个）；引用回链的字母序号来自 CSS `counter()`（35 个，见下方限制）；8 个 `role="columnheader button"` 表头 Chrome 判为 button |
| Hacker News | 256 / 256 / 224 | 全部是评论数、发布时间、新上榜帖子的变化 |

耗时：

- 本地页面每页 11–52 毫秒；
- 公开网站：example 33 毫秒、HN 0.3 秒、GitHub 0.8 秒、MDN 1.2 秒（10 个 frame）、维基百科 3.1 秒（约 2500 个引用）。

V13b 过程中修正的问题，以及对正式实现的要求：

- **懒加载 iframe**：注入之后才出现的 frame 里没有 content script。
  - 现象：`captureSnapshot` 整体失败，`observe` 退回 `DOM.getDocument`，最后只剩 AX 树。引用变少、链接没有 href，并且偶发"文档身份变化"错误。
  - 正式实现：
    - 传输层遇到 `Receiving end does not exist` 时，对该 frame 补注入再重试；
    - 对受控标签页监听 `webNavigation.onCommitted` 提前注入（仍符合 D10 方案 B）；
    - 兼容层在子 frame 失败时只丢弃该 frame 子树，按拿不到的 OOPIF 处理；根 frame 失败才报错。
- **导航判定**：`tabs.update` 之后，`tabs.get` 立刻返回新 URL，但旧文档的 `readyState` 仍是 `complete`。
  - 按 URL + `complete` 判定会读到旧页面，表现为结果整体错位一页。
  - 正式驱动要用文档身份判定，例如 content script 返回的 `performance.timeOrigin`。
- **注册表必须覆盖插值源码**：`snapshot-owner-sizes` 这段源码里插值了 `${owners.size}`。Firefox 一侧有 2 个 owner 时生成的字符串不在注册表里，`observe` 走了降级路径，结果仍然正确，但这证明 4.2 节的 `arguments` 改造和 lint 规则是必需的。
- **名称计算向 Chrome 对齐**：`dom-accessibility-api`（0.5.16 和最新的 0.7.1）会对每个子元素的结果做 `trim()`，并且不遍历 shadow DOM。
  - 现在的做法：先用库的结果做语义校验（忽略空白和大小写比较）；一致时，按 Chrome 的规则输出：
    - 保留元素间的空白；
    - `<br>` 和 `<wbr>` 算作空格；
    - 应用 `text-transform`；
    - 计入可见的 `::before`/`::after`（支持替代文本语法 `content: "x" / "alt"`）；
    - 按扁平树穿透 shadow root 和 slot；
    - 后代元素没有渲染文本时退回用 `title`（accname 2I）。
  - 角色方面：作用域内的 `header`/`footer` 映射为 `sectionheader`/`sectionfooter`；`th` 按 `scope`、`thead` 和同行是否有 `td` 区分 `rowheader`/`columnheader`。
- **WXT Firefox 构建**：`wxt build -b firefox --mv3` 1.2 秒成功。manifest 还缺 `browser_specific_settings.gecko.id`、`strict_min_version: "153.0"`、`data_collection_permissions`，并且带着 Firefox 用不到的 `debugger`、`offscreen` 权限。这些归入 S-01。

已知限制：

- **点击监听**：页面里只能识别原生可点击元素和 `onclick` 等属性，看不到 `addEventListener` 加的监听。Chrome 的 `isClickable` 能看到，这是兼容层的固有差异。
  - 维基百科外观设置里，Chrome 多出 7 个 label 按钮就是这个原因。
  - 靠 VOM 已有的 `cursor: pointer` 启发式部分弥补。
- **CSS 计数器**：`content: counter(…)` 在 `getComputedStyle` 里拿不到计算值，引用回链的 a/b/c 序号会显示成隐藏文字里的数字。可以对常见的 `lower-alpha`/`decimal` 计数器做有限模拟，优先级低。
- **`::marker`**：位置只能近似。
- **多重 role**：如 `role="columnheader button"`，与 Chrome 的取舍不同，属于长尾问题。

仍待完成：

- Windows 上跑 V6/V11/V15，Linux 上跑 V6；
- V13 后续：悬停探测和视觉层用到的其余 CDP 方法；截图、拖拽、滚轮、文件上传还没有接到兼容层。交互路径已用真实 `handleClick` / `handleFill` / `handleSelect` / `handlePress` / `handleHover` 跑通 `evals/browser` 的 4 个 smoke（form-controls、hover-inspect、navigation、generated-form），见 `__tests__/interaction-parity.browser.test.ts`。这不是完整的 eval CLI（没有 daemon、截图和站点事件服务）。

---

## 14. 风险

| 风险 | 影响 | 对策 |
|---|---|---|
| CDP 兼容层语义模拟不完整（`getFullAXTree`、`DOMSnapshot` 尤其复杂） | 中（V13a 后由"高"下调） | V13a/V13b 已证明：纯扩展模式下，`observe` 在本地页面和 `evals` fixture 上与 Chrome 逐字节一致，在 GitHub、MDN 上可操作引用 100% 一致。剩余风险在长尾（`addEventListener` 点击监听、CSS 计数器、多重 role、复杂叠层），以及交互类方法尚未验证；按 `evals` 失败项迭代；未覆盖的方法明确返回 `Unsupported` |
| AMO 审核拒绝（自动化控制、敏感权限、数据传输） | 高 | M0 试审；按 D3 结论设计；准备审核说明 |
| 增强模式的 webdriver 标记引发用户投诉 | 中 | 告知、回到普通模式的提示；0.6 引入运行中开启 |
| 平台差异（Restart Manager、SIGTERM、Snap / Flatpak） | 中 | V6 / V11；不支持时明确提示 |
| Mozilla 改动 RemoteAgent 行为 | 低 | 版本检测 + CI 跟进每个版本 |

---

## 15. D4、D10 决策说明（已确认）

### D4 最低 Firefox 版本：153（支持当前 ESR）

**ESR**（Extended Support Release，延长支持版）是 Mozilla 给企业和机构用的 Firefox 版本：大约每年发布一个主版本，之后只接收安全修复、不加新功能，支持期约一年多。普通用户用的正式版每 4 周升一个大版本。

当前状态：正式版 160；**ESR 153**（2026-07-21 发布，2027-09-21 停止支持）；下一个 ESR 175 预计 2027-06-29 发布。ESR 140 已于 2026-09-29 停止支持。

| 选项 | 覆盖面 | 代价 |
|---|---|---|
| A. 最低 160，只支持正式版 | 普通用户 | 企业和机构用户（大量使用 ESR）无法使用 |
| B. **最低 153，支持当前 ESR**（✅ 已选） | 普通用户 + 企业 / 机构 | 只能使用 153 已有的 API（V12 验证）；测试矩阵多一列 |

落地要求：

- manifest：`browser_specific_settings.gecko.strict_min_version = "153.0"`。
- 开发约束：只使用 153 已有的扩展 API 和 BiDi 命令；新版本才有的接口必须做特性检测并提供降级，不能作为必需路径。ESR 153 实测只缺 BiDi 录屏（154 起），已按版本分档（D8）。
- 测试矩阵：ESR 153 与当前正式版都要跑全量 `evals/browser`；CI 固定一个 ESR 153 任务。
- ESR 175 发布（预计 2027-06-29）后，下一个版本评估是否把最低版本提到 175；ESR 153 停止支持（2027-09-21）后再提。

### D10 对话框和控制台 hook 的注入范围：只注入 BrowserSkill 控制的标签页（方案 B）

**背景**：纯扩展模式下，要处理 `alert/confirm/prompt` 弹窗、收集页面控制台日志，唯一办法是在页面自己的脚本运行之前，把我们的代码注入页面，替换 `window.alert`、`console.log` 等函数。问题是 Firefox 的注入接口是**按网址匹配**的，不能按“某个标签页”注册。

| 选项 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| A. 全局注入 | 用 `scripting.registerContentScripts` 对所有网址注册；脚本先判断自己是否在 Agent 标签页里，不是就不做事 | 能在页面最早的脚本之前生效，拦截最全 | 我们的代码会出现在**用户自己的所有标签页**里（网银、邮箱等），函数被替换过的痕迹可以被网站察觉；有性能开销；有违反 AMO“No Surprises”条款的风险。另外“是否 Agent 标签页”要异步询问后台，回复之前触发的弹窗仍然漏掉 |
| B. **只注入 Agent 标签页**（✅ 已选） | 在 Agent 标签页导航提交时（`webNavigation.onCommitted`）用 `scripting.executeScript({injectImmediately: true, world: "MAIN"})` 注入 | 用户自己的标签页完全不受影响；符合 AMO 政策 | 注入可能略晚于页面最开头的内联脚本，极少数“页面一打开就弹窗”的情况会漏拦截；漏掉时弹窗会卡住页面，兼容层通过超时识别，返回 `DialogPending` 并提示使用增强模式（增强模式下对话框走 BiDi，没有这个问题） |

落地规则：

- **“受控标签页”的范围**：BrowserSkill 会话里的标签页，包括 Agent Window 里的标签页，以及借用期间的用户标签页（`tab_borrow` 到 `tab_return` 之间）。用户自己的其他标签页一律不注入任何脚本，包括 `ISOLATED` world 的 content script（manifest 里不声明 `content_scripts`，全部改为按需 `executeScript`）。
- **注入时机**：受控标签页在每次导航提交（`webNavigation.onCommitted`，含 iframe）时，用 `scripting.executeScript({target:{tabId, frameIds}, world:"MAIN", injectImmediately:true})` 注入；标签页刚加入会话时立即补注入一次。
- **归还和会话结束**：标签页归还或会话结束时，通知页面里的 hook 恢复原始函数、停止上报；之后再导航也不会重新注入。
- **已知限制（V14 实测）**：注入发生在导航提交之后 2–11 毫秒，此时页面 `<head>` 往往已经开始执行。凡是在 `<head>` 解析阶段**同步**触发的弹窗（内联脚本里直接 `alert`、`setTimeout(0)`、iframe 的内联脚本）和 `<head>` 里输出的日志，**会稳定漏掉**；`<body>` 开始之后触发的（`DOMContentLoaded`、`load`、用户操作、定时器）全部能拦截。控制台结果里注明 `capture_started_at`，让 Agent 知道更早的日志没有采集；增强模式下对话框和日志走 BiDi，没有这个限制。
- **漏拦截处理**：hook 生效前出现的弹窗会卡住页面；兼容层发现页面脚本超时无响应时，返回 `DialogPending`（`data.reason = "dialog_before_hook"`），提示用户手动处理或改用增强模式。
- **V14** 用常见站点和“页面一打开就弹窗”的测试页统计漏拦截比例；结果写进 `docs/firefox.md` 的已知限制。

---

## 16. 后续版本展望

- **0.6**：运行中开启 BiDi（Mozilla 远程控制按钮进入正式版，或 Nightly / Developer Edition），不重启、`navigator.webdriver=false`；重启方案降级为兜底；企业渠道版本评估。
- **0.6+**：根据 `input_fidelity` 和失败特征自动升级；更多能力从 BiDi 迁回内置接口。
