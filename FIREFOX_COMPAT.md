# BrowserSkill Firefox 兼容性清单

> 基线：BrowserSkill `main`（`e380cbcc`），Firefox 160 正式版（本机实测 + 安装包内 API schema / 源码核对）。
> 原则：**优先用 WebExtension 能力（`browser.*` API、content script、`scripting`）实现，BiDi 只作为兜底**。
>
> **更新（AMO 政策核对后）**：AMO 规定 `userScripts` 只允许用户脚本管理器使用，且扩展不得执行远程代码（公开上架和自行分发都适用）。因此本文中“evaluate 改走 `userScripts`”的方案作废：`tool.evaluate` 只能在增强模式下由 daemon 通过 BiDi `script.evaluate` 执行。以 `FIREFOX_V0.5_PLAN.md` 第 0 节为准。

## 图例

| 标记 | 含义 |
|---|---|
| ✅ | 纯扩展可兼容（可能需要重写实现，但能力对等） |
| ⚠️ | 部分兼容：能做，但有降级、可被页面察觉或需要原型验证 |
| ❌ | 纯扩展无法实现，只能依赖 BiDi 或放弃 |
| 🔴 | **重点不兼容 / 高风险项** |

---

## 一、不兼容重点速览 🔴

| # | 能力 | 问题 | 影响的工具 | BiDi 兜底 |
|---|---|---|---|---|
| 1 | **可信输入事件（`isTrusted=true`）** | 扩展只能派发合成事件：<br>• 不授予用户激活：`window.open` 会被拦截弹窗、文件选择框打不开、剪贴板 / 全屏 / 有声播放受限<br>• 不触发 CSS `:hover`<br>• 合成键盘事件不会输入文字，也不触发 Tab 切焦点、快捷键等默认行为<br>• 合成滚轮事件不会真正滚动<br>• 校验 `isTrusted` 的风控 / 支付页面直接失效 | click、hover、press、wheel、drag、fill（部分）、cooperate、VOM 悬停感知 | `input.performActions` |
| 2 | **原生 JS 对话框** | `alert/confirm/prompt` 只能在 MAIN world 于 `document_start` 预先替换函数来“接管”：<br>• 页面可察觉<br>• 注入前触发的会漏掉<br>• **`beforeunload` 对话框无法处理** | dialog_status / dialog_accept / dialog_dismiss、导航被对话框阻塞的检测 | `browsingContext.handleUserPrompt` |
| 3 | **后台标签页执行** | 没有 `Emulation.setFocusEmulationEnabled` 的替代：<br>• 后台标签页 `document.hidden=true`，`requestAnimationFrame` 暂停、定时器被节流<br>• 依赖焦点的页面逻辑不可靠<br>• 后台截图能否成功待验证 | background execution、task preview、后台截图 / 录屏 | 部分（BiDi 也没有焦点模拟） |
| 4 | **设备模拟** | 纯扩展做不到：<br>• 设备像素比（DPR）、移动端视口<br>• 触摸模拟<br>• UA Client Hints 元数据<br>UA 只能靠改请求头 + 覆写 `navigator.userAgent`，结果不完整且可被察觉 | emulate | `setViewport`、`emulation.setUserAgentOverride`（160 无触摸模拟） |
| 5 | **录屏 / 视频** | 没有 CDP screencast：<br>• Firefox 没有 `tabCapture`<br>• `getDisplayMedia` 每次都要用户授权<br>• 只能用 `tabs.captureTab` 轮询截帧，帧率低、开销大 | video、record 的画面部分 | `browsingContext.startScreencast`（160 已有，格式待验证） |
| 6 | **控制台的浏览器级消息** | 页面里 hook `console.*` 和 `onerror` 能拿到页面日志，但拿不到浏览器自己产生的消息：<br>• CSP 违规的完整文本、混合内容警告<br>• 网络错误、废弃 API 警告 | console、debug 的证据链 | 订阅 `log.entryAdded` |
| 7 | **执行 Agent 下发的任意代码** | AMO 禁止扩展执行远程代码，`userScripts` 也不允许本扩展使用；扩展自身 CSP 也禁止 eval。<br>• evaluate 只能走 BiDi（增强模式）<br>• request_help 完成条件改为结构化条件<br>• 工具内部的函数字符串改为打包进扩展的预编译函数 | evaluate、request_help 的完成条件、debug 观察脚本 | `script.evaluate` |
| 8 | **无障碍树（AX tree）** | 扩展拿不到浏览器真实的无障碍树，只能在 content script 里按规范自行计算 role / name：<br>• 对 `aria-owns`、CSS 生成内容、表单关联等情况存在偏差 | snapshot、observe、VOM（视觉对象模型）、extract | BiDi 也只有 `locateNodes` 的无障碍定位，同样没有整棵树 |
| 9 | **网络请求的部分细节** | `webRequest` 拿不到：<br>• DNS / TCP / TLS 分段耗时<br>• 请求发起栈（initiator stack）<br>• WebSocket 帧<br>mock 时无法改写 HTTP 状态码 | network、debug 网络面板与 network-control | `network.*` 加 `addDataCollector` |
| 10 | **下载重命名 / 归属** | Firefox **不支持 `downloads.onDeterminingFilename`**，页面发起的下载没法在开始前改名或改目录 | download、download-capture | `browser.setDownloadBehavior` |
| 11 | **通知按钮** | Firefox 的 `notifications.buttons` 在 schema 里标为 `unsupported`，`onButtonClicked` 不会触发 | 借用标签页确认（Allow/Deny）、daemon 升级提示 | 无关（改 UI 即可） |

---

## 二、基础设施与扩展平台差异

| 项目 | Chrome 现状 | Firefox 方案 | 状态 |
|---|---|---|---|
| 浏览器自动化通道 | `chrome.debugger` + CDP（约 100 个方法） | Firefox 没有 `debugger` API，CDP 已在 141 移除。**要先把驱动层抽象成语义接口**（click / type / screenshot / evaluate / frames / network…），再分别实现 content script 版和 BiDi 版 | 🔴 架构级改造 |
| 后台脚本 | MV3 service worker | Firefox MV3 用 `background.scripts`（事件页，有 DOM）。WXT 能处理，但挂起和唤醒的语义不同，需要回归长连接和定时任务 | ⚠️ |
| `offscreen` 文档（视频编码） | `chrome.offscreen` | Firefox 没有这个 API，但事件页本身有 DOM，可以直接在后台页或隐藏的扩展页里运行编码器 | ✅ |
| 扩展 ID / 签名 | 固定的 32 位 a–p ID | 需要在 `browser_specific_settings.gecko.id` 声明 ID，正式版必须经过 AMO 签名 | ✅ |
| **daemon 来源校验** | `origin_allowed()` 只接受 `chrome-extension://<32位a-p>`（`crates/bsk-cli/src/daemon/ws.rs`） | Firefox 的来源是 `moz-extension://<UUID>`，**UUID 每个配置文件安装时随机生成**。daemon 要放行这种格式，身份仍由现有的 HMAC 配对保证 | ⚠️ 需要改 daemon |
| **扩展连接 daemon 的 WebSocket** | 后台脚本连接 `ws://127.0.0.1:52800` | 已实测（Firefox 160，未开启 BiDi）：**MV3 默认 CSP 含 `upgrade-insecure-requests`，会把 `ws://127.0.0.1` 升级成 `wss://`，导致连接失败**。在 manifest 里显式声明 `content_security_policy.extension_pages: "script-src 'self'"` 后连接成功；`Origin` 为 `moz-extension://<UUID>` | ⚠️ 改 manifest 即可 |
| 握手时识别浏览器 | `detectBrowserMeta` 只按 Chromium 判断 | 增加 Firefox 识别（`runtime.getBrowserInfo()`） | ✅ |
| 消息与存储 | `runtime` / `storage.local` / `storage.session` / `alarms` / `idle` | 全部支持（`storage.session` 从 115 起） | ✅ |
| 标签页分组 | `tabs.group` / `tabGroups` | Firefox 160 已提供 `tabGroups` 和 `tabs.group`（已在 schema 中确认）；颜色、折叠等细节需要核对 | ✅ |
| `action.openPopup` | 用于升级提示 | 160 有这个接口，但没有用户手势时能否打开需要验证 | ⚠️ |
| 通知按钮 | 借用确认、升级提示 | 🔴 不支持按钮。改成扩展弹窗、独立的扩展页面窗口，或者用 Agent 遮罩里的页内确认 | ⚠️ 改 UI |
| 无痕窗口 | `extension.isAllowedIncognitoAccess` | 支持，但需要用户在附加组件管理里允许“在隐私窗口中运行” | ✅ |
| 调试提示条 | Chrome 会全局显示“正在调试此浏览器” | 纯扩展方案没有这个提示条 | ✅ 更好 |

---

## 三、工具能力逐项对照

### 3.1 会话、窗口、标签页

| 能力（协议方法） | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `session.start` / `tool.session_start` / `session.start_tracked` | `windows.create` 创建 Agent Window，加分组和遮罩 | 同一套 `browser.windows` / `tabs` / `tabGroups` 接口，遮罩用 content script UI | ✅ |
| `session.stop` / `stop_all` / `list` / `run_log` / `request` | 会话管理器 + 窗口和标签页事件 | 同上；关窗、拖走标签页靠 `windows.onRemoved` 和 `tabs.onDetached/onAttached` | ✅ |
| `tool.window_resize` | `windows.update`，用 `Page.getLayoutMetrics` 读视口 | `windows.update` 调整窗口；视口尺寸由 content script 读 `innerWidth/innerHeight` | ✅ |
| `tool.tab_list` / `tab_create` / `tab_close` / `tab_select` | `tabs.*` | `browser.tabs.*` | ✅ |
| `tool.tab_borrow` / `tab_return` | `tabs.move` 跨窗口 + 通知确认 | `tabs.move` 可用；**确认 UI 要从通知按钮改成弹窗或页内确认** | ⚠️ |
| `browser.list` | daemon 侧 | 无差异 | ✅ |

### 3.2 导航与等待

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.navigate` | `Page.navigate` + 生命周期事件 + 网络事件 | `tabs.update({url})` + `webNavigation.onBeforeNavigate/onCommitted/onDOMContentLoaded/onCompleted/onErrorOccurred` | ✅ |
| `navigate_back` / `navigate_forward` | `Page.navigateToHistoryEntry` | `tabs.goBack/goForward`（不能跳到任意历史项，但够用） | ✅ |
| `tool.reload` | `Page.reload` | `tabs.reload({bypassCache})` | ✅ |
| `wait_for_navigation` | 生命周期事件 + 网络空闲 | `webNavigation` 事件 + 按标签页统计 `webRequest` 未完成请求，自己计算网络空闲 | ✅ |
| `wait_for_element` | `Runtime.callFunctionOn` 轮询 | content script 里用 `MutationObserver` 或轮询 | ✅ |
| `wait_ms` | 计时 | 计时 | ✅ |
| 同文档导航（hash / pushState） | `Page.navigatedWithinDocument` | `webNavigation.onReferenceFragmentUpdated/onHistoryStateUpdated` | ✅ |
| 导航被对话框阻塞 | `Page.javascriptDialogOpening` | 🔴 见第一节第 2 项 | ⚠️ |

### 3.3 页面读取与感知

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.snapshot` / `tool.observe`（VOM） | `Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot` + `DOM.*` + 隔离环境 | content script 遍历 DOM，结合 `getComputedStyle` 和 `getBoundingClientRect`，role / name 自行计算（可用 `dom-accessibility-api` 这类库）。**元素引用要从 CDP 的 `backendNodeId` 改成扩展自己维护的引用表（每个 frame 一份，存 `WeakRef`）** | ⚠️ 🔴 无障碍树精度（第一节第 8 项） |
| `tool.read` | `Runtime.callFunctionOn` + frame 树 | content script（`all_frames`）+ `webNavigation.getAllFrames` | ✅ |
| `tool.extract` | `Runtime.callFunctionOn` | content script | ✅ |
| `tool.get_html` | `DOM.getOuterHTML` | content script 读 `outerHTML`；Firefox 专有的 `element.openOrClosedShadowRoot` 能进入 closed shadow root | ✅ |
| 跨域 iframe | `Target.setAutoAttach` + `DOM.getFrameOwner` | 每个 frame 注入 content script；Firefox 专有的 `runtime.getFrameId(iframeElement)` 可以把 iframe 元素对应到 frameId；坐标要逐层累加 | ⚠️ 坐标合成复杂 |
| 命中测试（`target-hit`） | `DOM.getNodeForLocation` | `document.elementFromPoint`，跨 frame 时逐层下钻 | ✅ |
| 元素几何（盒模型、内容四边形） | `DOM.getBoxModel/getContentQuads` | `getBoundingClientRect` / `getClientRects` + frame 偏移 | ✅ |
| VOM 悬停感知 | `Input.dispatchMouseEvent` 让菜单展开 | 合成 `mouseover` / `mouseenter` 能触发 JS 菜单，**触发不了 CSS `:hover` 菜单** | 🔴 ⚠️ |
| 文档身份 / 稳定判定 | 隔离环境 + `Runtime.evaluate` | content script 的隔离环境本身就满足 | ✅ |

### 3.4 交互

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.click` | `Input.dispatchMouseEvent`（可信事件） | `element.click()` 或合成 pointer / mouse 事件序列。`click()` 会执行元素的默认激活行为（跳转链接、勾选、提交表单），**但不授予用户激活，`isTrusted=false`** | 🔴 ⚠️ |
| `tool.hover` | 可信鼠标移动 | 合成事件，**没有 CSS `:hover`** | 🔴 ⚠️ |
| `tool.drag` | `Input.dispatchMouseEvent` + `dispatchDragEvent` | 合成 `DragEvent` 加 `new DataTransfer()`：对 JS 拖拽库大多有效，**浏览器原生拖放（跨 frame、拖文件）做不到** | 🔴 ⚠️ |
| `tool.wheel` | 可信滚轮 | 合成 `WheelEvent` 能触发页面监听，但**不会真正滚动**，要再补一次 `scrollBy` | ⚠️ |
| `tool.scroll_to` | `DOM.scrollIntoViewIfNeeded` 等 | `element.scrollIntoView()` / `scrollTo` | ✅ |
| `tool.focus` / `tool.blur` | `DOM.focus` + 焦点模拟 | `element.focus()/blur()`；窗口不在前台时焦点状态不可靠 | ⚠️ |
| `tool.fill` | `Input.insertText` + 键盘事件 | 用原生 value setter 赋值，再派发 `input` / `change`（兼容 React）；contenteditable 用 `document.execCommand('insertText')`（由它产生的 input 事件是否可信需要验证） | ⚠️ |
| `tool.press` | `Input.dispatchKeyEvent` | 合成 `KeyboardEvent` **不会执行默认行为**。Enter 提交可改用 `form.requestSubmit()`，Tab 可以自己算下一个焦点，**系统快捷键和需要可信按键的场景做不到** | 🔴 ⚠️ |
| `tool.select` | `Runtime.callFunctionOn` | 设置 `option.selected`，再派发 `input` / `change` | ✅ |
| `tool.upload` | `DOM.setFileInputFiles` + `Page.setInterceptFileChooserDialog` | 直接给 `<input type=file>` 赋值：`input.files = dataTransfer.files`，`File` 由 `transfer.*` 传来的字节构造。**拦截页面自己打开的原生文件选择框（`showOpenFilePicker` 或 `input.click()`）只能在 MAIN world 里 hook，不可靠** | ⚠️ |
| `tool.cooperate`（人机协作动作守卫） | `DOM.*` + `Input.*` + `Browser.mutate` | 动作守卫可以在 content script 里重做；底层输入继承上面各项的限制 | ⚠️ |
| 文件拖放（`file-drop-transaction`） | `Input.dispatchDragEvent` 拖入文件 | 合成 `drop` 事件，带上包含 `File` 的 `DataTransfer`，对多数 JS 上传区有效 | ⚠️ |

### 3.5 截图

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.screenshot`（视口、元素裁剪） | `Page.captureScreenshot` | Firefox 专有的 `tabs.captureTab(tabId, {rect, scale})`，`rect` 用页面 CSS 像素坐标，可以直接裁剪元素 | ✅ |
| `tool.screenshot_full_page` / 长截图 | `Page.captureScreenshot` 加滚动拼接 | `captureTab` 的 `rect` 可以超出视口，**有望一次截完整页**；超大页面需要分块（尺寸上限待验证） | ⚠️ 待验证，可能比 Chrome 更好 |
| 后台标签页截图 / 任务预览 | CDP 后台截图 | `captureTab` 对非活动标签页是否能正常渲染，**需要验证** | 🔴 ⚠️ |
| `screenshot_read` / `screenshot_release` | 扩展内缓存 | 无差异 | ✅ |

### 3.6 下载

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.download`（主动下载） | `downloads.download` | `downloads.download({url, filename, saveAs:false})` | ✅ |
| 捕获页面发起的下载 | `onDeterminingFilename` + `Page.downloadWillBegin` | 🔴 **没有 `onDeterminingFilename`**：只能用 `downloads.onCreated` 观察；要改目录，只能先取消再用 `downloads.download` 重新下载（POST 或一次性 URL 会失败）。下载对应到哪个标签页只能靠 URL / referrer 推断 | ⚠️ |
| 删除 / 取消 | `removeFile` / `cancel` | 支持 | ✅ |

### 3.7 对话框

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `dialog_status` / `dialog_accept` / `dialog_dismiss` | `Page.javascriptDialogOpening` + `handleJavaScriptDialog` | 用 `scripting.registerContentScripts({world:"MAIN", runAt:"document_start", allFrames:true, matchAboutBlank:true})` 预先替换 `alert/confirm/prompt`，记录消息并按指令返回结果 | 🔴 ⚠️（`beforeunload` 做不到，页面可察觉） |

### 3.8 控制台、网络、调试

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.console` | `Runtime.enable` + `Log.enable`（按需开启，见 #454） | MAIN world 在 `document_start` hook `console.*`、`error`、`unhandledrejection`、`securitypolicyviolation`，通过 `CustomEvent` 传给 content script。Firefox 可以用 `exportFunction` / `wrappedJSObject` 从 content script 直接装 hook，更隐蔽 | 🔴 ⚠️（缺浏览器级消息） |
| `tool.network`（请求列表、头、状态、POST 体、响应体） | `Network.*` + `getResponseBody` | `webRequest.onBeforeRequest(requestBody)/onSendHeaders/onHeadersReceived/onCompleted/onErrorOccurred`；**响应体用 Firefox 专有的 `webRequest.filterResponseData`**，需要 blocking 权限，而且只在开启采集时才挂上 | ✅（细节缺口见第一节第 9 项） |
| debug 网络控制（mock、拦截、失败注入） | `Fetch.enable/fulfillRequest/failRequest/continueRequest` | blocking `webRequest` 支持 `cancel`、`redirectUrl` 和改请求头 / 响应头，改响应体用 `filterResponseData`。**改不了状态码**；不发请求直接返回 mock 只能重定向到 `data:` URL（有 CORS 限制） | ⚠️ |
| debug 观察器（页面回调、隔离环境脚本） | `Runtime.addBinding` + `addScriptToEvaluateOnNewDocument` | `scripting.registerContentScripts`（MAIN / ISOLATED）+ `CustomEvent` 或 `postMessage` 桥接 | ✅（页面可察觉） |
| debug 性能（长任务、LCP 等） | 页面内 `PerformanceObserver` + CDP | 页面内 `PerformanceObserver`，跨域资源要有 `Timing-Allow-Origin` 才能拿到详细耗时 | ✅ |
| debug 历史、证据、归档 | 扩展存储 | 无差异 | ✅ |

### 3.9 脚本执行与模拟

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.evaluate` | `Runtime.evaluate`（绕过页面 CSP） | ~~`userScripts.execute`~~（AMO 政策不允许）。纯扩展模式**不提供**；增强模式由 daemon 通过 BiDi `script.evaluate` 执行 | 🔴 |
| `tool.emulate`（视口、DPR、mobile、UA、UA 元数据、触摸） | `Emulation.*` | 视口只能调整窗口尺寸（近似）；UA 用 `webRequest` 改请求头加 MAIN world 覆写 `navigator.userAgent`（可被察觉）；**DPR、mobile、触摸、Client Hints 做不到** | 🔴 ❌（大部分） |
| 后台执行（`background-execution`、焦点模拟） | `Emulation.setFocusEmulationEnabled` | 没有替代方案 | 🔴 ❌ |

### 3.10 录制、视频、人机协作

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `tool.record_start` / `record_stop` / `record_await`（录制用户操作步骤） | content script 监听事件 + 隔离环境判定页面稳定 | content script 监听用户真实事件（这些事件本来就是可信的） | ✅ |
| `tool.video` | `Page.startScreencast` + offscreen 编码 | 用 `captureTab` 轮询截帧，在后台页里编码（WebCodecs 或 MediaRecorder + canvas）。**帧率低，不能稳定录后台标签页** | 🔴 ⚠️ |
| `tool.request_help` | 遮罩 UI + 用 `Runtime.evaluate` 判定完成条件 | 遮罩 UI ✅；完成条件改成 content script 可以判断的结构化条件（选择器、URL、文本），不再执行任意表达式 | ⚠️ |
| `operation_await` / `operation_cancel` | 扩展内实现 | 无差异 | ✅ |

### 3.11 传输、鉴权、审计、系统

| 能力 | Chrome 实现 | Firefox 方案 | 状态 |
|---|---|---|---|
| `transfer.*`（大文件分块传输） | WebSocket 协议 | 无差异 | ✅ |
| `local_auth.*`（配对、设备、轮换、模式） | IndexedDB + HMAC | 无差异；daemon 侧要放行 `moz-extension://` 来源（见第二节） | ⚠️ |
| `audit.request` | 扩展内实现 | 无差异 | ✅ |
| `system.handshake` / `ping` / `status` | WebSocket | 增加 Firefox 的浏览器信息 | ✅ |
| `cancel` | 协议层 | 无差异 | ✅ |

---

## 四、Firefox 独有、可以利用的能力

| 能力 | 用途 |
|---|---|
| `tabs.captureTab(tabId, {rect, scale})` | 截指定标签页、按页面坐标裁剪，可能一次截完整页 |
| `webRequest.filterResponseData` | 读取和改写响应体，网络采集与 mock 的核心 |
| MV3 下仍支持 blocking `webRequest` | 请求拦截、重定向、改请求头和响应头 |
| `runtime.getFrameId(element)` | 把 iframe 元素对应到 frameId，用于跨 frame 坐标合成 |
| `element.openOrClosedShadowRoot` | 在 content script 里进入 closed shadow DOM |
| `exportFunction` / `cloneInto` / `wrappedJSObject` | 不切到 MAIN world，也能安全读写页面对象、安装 hook |
| ~~`userScripts.execute` + `configureWorld({csp})`~~ | 技术上可行，但 AMO 只允许用户脚本管理器使用，本扩展不能用 |
| 事件页有 DOM | 不需要 offscreen 文档，后台页可以直接编码视频、处理图片 |

---

## 五、建议实施顺序

1. **CDP 兼容层**（决策 D2）：工具继续调用 `cdp.send(tabId, "Xxx.yyy")`，Firefox 上由兼容层把这些 CDP 方法翻译成 WebExtension API、content script 或 BiDi；Chromium 实现保持原样，作为回归基线。
2. **改造平台层**：Firefox 构建目标（WXT）、`gecko.id`、事件页；daemon 放行 `moz-extension://` 来源；握手识别 Firefox；把通知按钮改成其他 UI。
3. **纯扩展驱动的第一阶段（可用）**：会话和标签页、导航和等待、read / extract / get_html、截图（`captureTab`）、网络（`webRequest` + `filterResponseData`）、上传（给 `input.files` 赋值）、录制。
4. **纯扩展驱动的第二阶段（降级）**：VOM 和 snapshot 自行计算无障碍信息，引入扩展自己的元素引用表；合成输入事件的交互；对话框 hook；控制台 hook。evaluate 归入增强模式（AMO 政策）。
5. **BiDi 兜底（可选）**：把第一节标 🔴 的几项（可信输入、`beforeunload` 对话框、模拟、录屏、浏览器级控制台）放到“用户开启远程控制后”的增强模式。

### 需要先做原型验证的项

- [ ] `tabs.captureTab` 能否截后台标签页；用超出视口的 `rect` 截完整页时的尺寸上限
- [ ] `document.execCommand('insertText')` 产生的 `input` 事件是否可信，主流框架能否识别
- [ ] 合成 `DragEvent` + `DataTransfer` 对常见拖拽库（如 dnd-kit、react-beautiful-dnd、Sortable）是否有效
- [ ] `action.openPopup` 在没有用户手势时能否打开
- [ ] 对话框 hook 和控制台 hook 被 #454 那类反调试 / 风控脚本发现的概率
