# BrowserSkill 项目全量 Issue 综合分析与跟踪报告

> **生成时间**：2026-10-22  
> **数据范围**：Tencent/BrowserSkill 仓库全量 Issue（共计 **157** 个，其中 **50** 个开放，**107** 个已关闭）  
> **代码版本基准**：`v0.3.3` (Protocol 1.3)

---

## 目录

1. [Issue 总体概况与统计分析](#一issue-总体概况与统计分析)
2. [开放 Issue 优先级排序（P0–P4）](#二开放-issue-优先级排序p0p4)
3. [当前开放 Issue 完整清单（Open Issues，共 50 项）](#三当前开放-issue-完整清单open-issues共-50-项)
4. [已解决与关闭代表性 Issue 精选分析（Closed Issues）](#四已解决与关闭代表性-issue-精选分析closed-issues)
5. [核心系统痛点与技术建议专题分析](#五核心系统痛点与技术建议专题分析)

---

## 一、Issue 总体概况与统计分析

### 1. 状态分布
- **总 Issue 数量**：157 项
- **开放中（Open）**：50 项（占比约 31.8%）
- **已关闭（Closed）**：107 项（占比约 68.2%）

### 2. 核心模块与问题分类
当前所有 Issue 呈现出明显的集中趋势，主要涵盖以下 5 大领域：
1. **Windows 平台兼容性与进程生命周期**（占比约 22%）：Windows Job Object breakaway 限制导致后台守护进程启动受阻、控制台黑框残留、自更新在部分系统下的文件锁冲突与重启失败。
2. **CDP、反调试与复杂前端交互**（占比约 26%）：网站检测 DevTools/CDP 并引发自刷新循环、跨域 OOPIF（Out-of-Process iframe）输入穿透、Closed Shadow DOM / Popper 浮层元素无法探测、日期控件无法通过 `bsk fill` 填入。
3. **控制覆盖层（Overlay）与人机协作体验**（占比约 18%）：`Agent controlling` 遮罩卡死阻断交互、拖拽标签页导致状态未清理（即本地测试发现的缺陷）、中断信号的传递与状态机重置。
4. **会话沙盒设计与窗口管理**（占比约 18%）：独立代理窗口（Agent Window）与用户窗口的隔离成本、无痕模式（Incognito）隔离诉求、5 分钟空闲超时误杀长耗时任务。
5. **DeepSeek Harness (DSH) 插件集成与生态**（占比约 16%）：工具命名空间冲突、插件重载后工具恢复丢失、依赖版本 Peer-Dependency 约束。

### 3. 修复难度分级标准
- **低（Low）**：文档描述修正、单点配置透传、静态错误提示优化。
- **中（Medium）**：单个子模块内的逻辑修补（如添加特定类型输入支持、单点事件监听增加、选择器优化）。
- **高（High）**：涉及跨进程通信（CLI ↔ Daemon ↔ Extension）、CDP 协议会话路由、复杂前端渲染时序或多系统（Windows/macOS/Linux）适配。
- **架构级（Architecture）**：涉及核心安全沙盒变更、双轨控制权调度、多会话并发状态机重构。

---

## 二、开放 Issue 优先级排序（P0–P4）

### 1. 排序依据

BrowserSkill 的核心价值，是让 Agent 在用户真实的、已登录的浏览器里工作，同时让用户放心交出控制权。因此按"破坏的是哪一层"分级：

- **P0（尽快处理）**：信任边界失守。Agent 在未授权的标签页里执行脚本、第三方程序能冒充 BrowserSkill，或 Agent 读到的页面结果可能是伪造的。
- **P1（近期处理）**：核心工作流中断，或丢失用户的工作成果。例如遮罩卡死、会话被回收导致表单白填、命令卡住无法停止。
- **P2（排进计划）**：重要能力缺失，或特定平台、场景下不可靠，有替代方案或影响面有限。
- **P3（有余力再做）**：功能增强、体验优化、非官方支持浏览器、技术债。
- **P4（不排期）**：文档、流程、研究讨论、社区公告。

标注"仅看标题"的条目未打开原 Issue 核实正文，分级仅供参考。

### 2. P0（3 项）

| Issue | 问题 | 定级理由 | PR |
| --- | --- | --- | --- |
| [#420](https://github.com/Tencent/BrowserSkill/issues/420) | 出错后重新导航，`evaluate` 静默跑到用户另一个标签页 | Agent 在未借用、未确认的用户标签页中执行脚本且不报错，直接违背"只操作代理窗口和借用标签页"这一核心边界 | [#449](https://github.com/Tencent/BrowserSkill/pull/449) |
| [#273](https://github.com/Tencent/BrowserSkill/issues/273) | daemon 接受任意浏览器扩展连接 | v0.3.3 的 `origin_allowed` 仍只校验 ID 格式；第三方扩展可抢先注册为唯一浏览器，向 Agent 返回伪造的页面内容和截图 | [#363](https://github.com/Tencent/BrowserSkill/pull/363)、[#455](https://github.com/Tencent/BrowserSkill/pull/455) 未合并；[#274](https://github.com/Tencent/BrowserSkill/pull/274) 已关闭 |
| [#402](https://github.com/Tencent/BrowserSkill/issues/402) | 扩展不验证 daemon 身份 | 与 #273 方向相反：本机任何进程占住 52800 端口，即可驱动扩展的全部能力，包括在已登录页面执行 JS | [#424](https://github.com/Tencent/BrowserSkill/pull/424)–[#432](https://github.com/Tencent/BrowserSkill/pull/432) 本地配对认证草稿系列（未显式关联） |

建议将 #273 与 #402 合并为"本地通道双向认证"专项：扩展认 daemon，daemon 认扩展。#363、#455 只解决 daemon 认扩展这一半；#424–#432 草稿系列在做双向配对，可作为统一方案评审。

### 3. P1（6 项，另有 1 个未提交的问题）

| Issue | 问题 | 定级理由 | PR |
| --- | --- | --- | --- |
| [#277](https://github.com/Tencent/BrowserSkill/issues/277) | "Agent 正在控制"遮罩卡死，拦截所有点击 | 页面完全不可用，只能重载扩展；修过两次后又被重新打开，说明清理路径不止一条 | [#284](https://github.com/Tencent/BrowserSkill/pull/284)、[#299](https://github.com/Tencent/BrowserSkill/pull/299) 已合并但未根治，**目前无进行中的 PR** |
| [#386](https://github.com/Tencent/BrowserSkill/issues/386) | 会话被回收，借用标签页里填了一半的表单丢失 | 丢失用户的工作成果（约 45 分钟、30 个字段）；用户手动操作不续期，回收前无提示 | [#457](https://github.com/Tencent/BrowserSkill/pull/457) |
| [#456](https://github.com/Tencent/BrowserSkill/issues/456) | 5 分钟空闲超时太短（仅看标题） | 与 #386 同源，应一起解决 | [#463](https://github.com/Tencent/BrowserSkill/pull/463)（环境变量配置空闲时长），与 #457 互补 |
| [#185](https://github.com/Tencent/BrowserSkill/issues/185) | 命令槽竞态，`session stop` 停不掉卡住的命令 | "停止"是用户收回控制权的最后手段，失效后只能重启 daemon；0.3.3 仍可复现 | [#419](https://github.com/Tencent/BrowserSkill/pull/419)（部分修复） |
| [#438](https://github.com/Tencent/BrowserSkill/issues/438) | 跨域 iframe 中的 `fill` / `press` 输入落到父页面 | 输入内容进入错误页面，若是密码会被父页面获取；修复范围小 | [#439](https://github.com/Tencent/BrowserSkill/pull/439) |
| [#401](https://github.com/Tencent/BrowserSkill/issues/401) | 安装脚本缺校验值时仍执行下载的二进制 | 供应链风险，修复成本很低，可作快速补丁 | [#400](https://github.com/Tencent/BrowserSkill/pull/400) |
| 未提交 | 标签页拖出代理窗口后遮罩不撤；按代码推断，结束会话时该标签页可能被一并关闭 | 本地测试发现，与 #277 同类（详见第五章第 1 节）；若"关闭已拖入用户窗口的标签页"可复现，应升为 P0 | 无 |

### 4. P2（14 项）

| Issue | 问题 | 备注 |
| --- | --- | --- |
| [#395](https://github.com/Tencent/BrowserSkill/issues/395) | daemon 重启后扩展长时间不重连 | 16 次仅出现 1 次，未稳定复现；草稿 PR [#460](https://github.com/Tencent/BrowserSkill/pull/460) 先补诊断 |
| [#376](https://github.com/Tencent/BrowserSkill/issues/376) | 下载更新期间新建会话，仍进入安装阶段 | 竞态窗口窄，但自动更新默认开启，可能中断任务；PR [#377](https://github.com/Tencent/BrowserSkill/pull/377) |
| [#454](https://github.com/Tencent/BrowserSkill/issues/454) | 反调试站点需要"静默挂载"模式 | 很多国内商业站点因此完全不可用；是 #465 中最能落地的一步 |
| [#465](https://github.com/Tencent/BrowserSkill/issues/465) | 反调试页面不可用，另含 7 类体验问题 | 综合性 Issue，建议拆分，多项与 #454、#386、#392 重复 |
| [#440](https://github.com/Tencent/BrowserSkill/issues/440) | `fill` 不支持日期、时间类输入框 | 表单场景常见；PR [#443](https://github.com/Tencent/BrowserSkill/pull/443) |
| [#461](https://github.com/Tencent/BrowserSkill/issues/461) | 闭合 Shadow DOM 中的下拉菜单无法点击 | 企业后台常见，目前没有任何兜底手段；无 PR（[#436](https://github.com/Tencent/BrowserSkill/pull/436) 处理跨 Shadow Root 输入事件，可能部分相关） |
| [#474](https://github.com/Tencent/BrowserSkill/issues/474) | Skill 未说明"交给用户操作必须调用 request-help" | 改文档即可显著减少用户被遮罩挡住的情况，成本很低；PR [#475](https://github.com/Tencent/BrowserSkill/pull/475) |
| [#390](https://github.com/Tencent/BrowserSkill/issues/390) | Skill 的防注入提示被安全插件误判，整段 Skill 被拦截 | 仅影响装了 dsh-defend 的用户，但表现为静默失效；PR [#416](https://github.com/Tencent/BrowserSkill/pull/416) |
| [#421](https://github.com/Tencent/BrowserSkill/issues/421) | 本地 WebSocket 无连接数上限和握手超时 | 本机拒绝服务风险；PR [#422](https://github.com/Tencent/BrowserSkill/pull/422) |
| [#471](https://github.com/Tencent/BrowserSkill/issues/471) | Windows GUI 宿主中弹出关不掉的控制台窗口 | PR [#473](https://github.com/Tencent/BrowserSkill/pull/473) 仅补文档，需宿主配合 |
| [#418](https://github.com/Tencent/BrowserSkill/issues/418) | macOS 上页面截图超时（仅看标题） | 截图是核心读取能力 |
| [#265](https://github.com/Tencent/BrowserSkill/issues/265) | Windows 上未连扩展时 `doctor` 卡住（仅看标题） | 诊断工具自身卡住，排障困难；PR [#275](https://github.com/Tencent/BrowserSkill/pull/275)（`--no-wait`） |
| [#218](https://github.com/Tencent/BrowserSkill/issues/218) | Windows 后台启动的 daemon 立即退出（仅看标题） | 可能与已关闭的 #268 重叠，需先确认是否已修复 |
| [#129](https://github.com/Tencent/BrowserSkill/issues/129) | 代理窗口标签页落在其他扩展页面时后续操作全部失败（仅看标题） | #420 引用过它，修 #420 时应一并确认；PR [#358](https://github.com/Tencent/BrowserSkill/pull/358) |

### 5. P3（18 项）

括号内为对应 PR，标"无 PR"的尚无人提交。

- **功能增强**：[#466](https://github.com/Tencent/BrowserSkill/issues/466) 无痕代理窗口（[#467](https://github.com/Tencent/BrowserSkill/pull/467) 已合并，DSH 侧 [#472](https://github.com/Tencent/BrowserSkill/pull/472) 未合并）、[#359](https://github.com/Tencent/BrowserSkill/issues/359) Agent 控制 JS 弹窗（[#378](https://github.com/Tencent/BrowserSkill/pull/378)、[#379](https://github.com/Tencent/BrowserSkill/pull/379)）、[#337](https://github.com/Tencent/BrowserSkill/issues/337) daemon 开机自启（[#397](https://github.com/Tencent/BrowserSkill/pull/397)）、[#335](https://github.com/Tencent/BrowserSkill/issues/335) Agent 查看调试控制台（[#356](https://github.com/Tencent/BrowserSkill/pull/356)）、[#132](https://github.com/Tencent/BrowserSkill/issues/132) 多任务并发冲突预检（[#357](https://github.com/Tencent/BrowserSkill/pull/357)）、[#140](https://github.com/Tencent/BrowserSkill/issues/140) 录制步骤关联网络请求（无 PR）。
- **窗口模型**：[#243](https://github.com/Tencent/BrowserSkill/issues/243) 在当前窗口内以标签页打开代理窗口（[#306](https://github.com/Tencent/BrowserSkill/pull/306) 草稿）、[#279](https://github.com/Tencent/BrowserSkill/issues/279) 复用已打开标签页（[#332](https://github.com/Tencent/BrowserSkill/pull/332)）。需求真实，但动到独立窗口的设计根基（激活标签页、窗口尺寸、焦点），应先做设计评审。
- **体验与错误提示**：[#391](https://github.com/Tencent/BrowserSkill/issues/391) 遮罩每帧重绘导致 CPU/GPU 偏高（[#408](https://github.com/Tencent/BrowserSkill/pull/408)）、[#396](https://github.com/Tencent/BrowserSkill/issues/396) `doctor` 提示选项顺序（[#399](https://github.com/Tencent/BrowserSkill/pull/399)）、[#385](https://github.com/Tencent/BrowserSkill/issues/385) 上传缺文件访问权限要失败三次才报错（[#415](https://github.com/Tencent/BrowserSkill/pull/415)）、[#392](https://github.com/Tencent/BrowserSkill/issues/392) Windows 嵌套 Job 报错误导（无 PR）、[#216](https://github.com/Tencent/BrowserSkill/issues/216) 打开浏览器后闲置不关（无 PR）。
- **非主流环境**：[#409](https://github.com/Tencent/BrowserSkill/issues/409) 无头浏览器远程认证失败（无 PR）、[#452](https://github.com/Tencent/BrowserSkill/issues/452) Vivaldi 兼容性（无 PR）。
- **需要更多信息**：[#334](https://github.com/Tencent/BrowserSkill/issues/334) 点击报 "authorization channel closed"（0.3.1，无 PR）、[#246](https://github.com/Tencent/BrowserSkill/issues/246) 连接时被断开（排障文档 [#294](https://github.com/Tencent/BrowserSkill/pull/294)）。
- **技术债**：[#388](https://github.com/Tencent/BrowserSkill/issues/388) 统一 Rust 与 TypeScript 协议定义（[#389](https://github.com/Tencent/BrowserSkill/pull/389)）。长期价值高，可随 P0 的通道认证改造一起推进。

### 6. P4（8 项）

[#383](https://github.com/Tencent/BrowserSkill/issues/383) Firefox 支持（基于 CDP，等于重写）、[#257](https://github.com/Tencent/BrowserSkill/issues/257) 360 极速浏览器、[#331](https://github.com/Tencent/BrowserSkill/issues/331) 认为借用机制没必要（扩展已有"借用前确认"开关）、[#219](https://github.com/Tencent/BrowserSkill/issues/219) Profile 命名（文档已有说明）、[#94](https://github.com/Tencent/BrowserSkill/issues/94) 录制引入 Agent 辅助、[#423](https://github.com/Tencent/BrowserSkill/issues/423) 实验报告、[#462](https://github.com/Tencent/BrowserSkill/issues/462) 结构化 Issue 模板（PR [#464](https://github.com/Tencent/BrowserSkill/pull/464) 已提交，可随手合并）、[#1](https://github.com/Tencent/BrowserSkill/issues/1) 社群公告。除 #462 外均无 PR。

**待分诊**：[#468](https://github.com/Tencent/BrowserSkill/issues/468)，标题只有环境信息；从关联 PR [#470](https://github.com/Tencent/BrowserSkill/pull/470)（解释 Windows IPC 拒绝访问）推断是 Windows 上 IPC 报"拒绝访问"，需阅读正文后定级。

### 7. 整体观察

- **最该先做的大多已有 PR。** P0 与 P1 的 9 项中，7 项有未合并的 PR，#402 有草稿系列；只有 #277 的两个 PR 都已合并却未根治，目前无人跟进。瓶颈在评审合并而非开发。
- **PR 扫描结果（2026-10-22）**：仓库共有 57 个未合并 PR（其中 11 个为草稿）。50 个开放 Issue 中有 32 个已有关联 PR，18 个没有。
- **会话生命周期是最集中的痛点。** #386、#456、#185、#277 和本地测试发现的拖拽问题，都围绕"会话何时结束、结束时页面和遮罩如何处理"，值得统一设计一次。
- **安全问题集中在本地通道。** 远程模式有配对和凭据，本地模式却完全没有认证，与"在你已登录的浏览器里工作"的定位反差很大。

---

## 三、当前开放 Issue 完整清单（Open Issues，共 50 项）

以下为截至 2026 年 10 月 22 日项目所有 **50 个 Open Issue** 的逐项详尽总结：

---

### [Issue #474] Make human-control handoff explicit in agent skills and DSH tool descriptions
1. **标题**：Make human-control handoff explicit in agent skills and DSH tool descriptions
2. **创建时间**：2026-10-22
3. **创建人**：chintoleung
4. **原始问题的简要描述**：Agent 在浏览器任务执行中仅在聊天窗口要求用户手动操作，而没有主动调用 BrowserSkill 的 `request-help` 机制，导致页面依然处于 Agent 控制遮罩下，用户无法正常点击和输入。
5. **修复难度**：**低（Low）**（主要是 Prompt 与 Skill 说明文档的明确规范，无需改动运行时架构）。
6. **是否已经有提交 PR**：**是**，[#475](https://github.com/Tencent/BrowserSkill/pull/475)（未合并）。
7. **后续更新描述**：作者提交了 PR #475，明确指出“在聊天中请求协助不能转移控制权，必须显式调用 request-help”，并添加了行为评测用例。
8. **是否已经修复关闭**：**否**（Open，PR 审核中）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #471] Windows: host-managed daemon leaves a visible console window in a GUI agent host
1. **标题**：Windows: host-managed daemon leaves a visible console window in a GUI agent host
2. **创建时间**：2026-10-21
3. **创建人**：FeiLZX3Km
4. **原始问题的简要描述**：在 Windows 11 GUI 宿主（如 Electron / DeepSeek Harness Desktop）中，以 `--foreground` 启动托管 daemon 时会弹出一个可见的控制台黑框，关闭它会导致整个后台守护进程终止。
5. **修复难度**：**中（Medium）**（需要处理 Windows 进程创建标志 `CREATE_NO_WINDOW` 与控制台句柄附加策略）。
6. **是否已经有提交 PR**：**是**，[#473](https://github.com/Tencent/BrowserSkill/pull/473)（未合并）。
7. **后续更新描述**：评论者经过排查发现 `bsk daemon start --foreground` 本身就是宿主调起的进程，无法在自身内部补传创建标志，因此通过 PR #473 澄清了 GUI 宿主应使用 `windowsHide: true` 启动 daemon 的集成规范。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #468] Windows；BrowserSkill CLI／扩展 0.3.3
1. **标题**：Windows；BrowserSkill CLI／扩展 0.3.3
2. **创建时间**：2026-10-20
3. **创建人**：leeky0718
4. **原始问题的简要描述**：（正文未核实）标题仅包含环境信息"Windows；BrowserSkill CLI／扩展 0.3.3"；从关联 PR #470 推断为 Windows 上 IPC 报"拒绝访问"。
5. **修复难度**：**待定**。
6. **是否已经有提交 PR**：**是**，[#470](https://github.com/Tencent/BrowserSkill/pull/470)（未合并）。
7. **后续更新描述**：待分诊。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**待分诊**（排序依据见第二章）

---

### [Issue #466] [Feature] Opt-in incognito Agent Window for isolated sessions
1. **标题**：[Feature] Opt-in incognito Agent Window for isolated sessions
2. **创建时间**：2026-10-19
3. **创建人**：Gruu6y
4. **原始问题的简要描述**：目前 Agent 窗口只能在用户的日常主 Profile 中打开，Agent 代用户登录产生的 Cookie 和存储会持久污染主环境，无法满足“一次性任务、用完即弃、隔离登录态”的需求，申请增加 `--incognito` 无痕模式选项。
5. **修复难度**：**中（Medium）**（需贯穿 `bsk-protocol`、CLI 参数解析、扩展端 `chrome.windows.create` 并在不支持时友好报错提示开启“在无痕模式下启用”）。
6. **是否已经有提交 PR**：**是**，[#467](https://github.com/Tencent/BrowserSkill/pull/467)（已合并）、[#472](https://github.com/Tencent/BrowserSkill/pull/472)（未合并）（#467 已合并，Issue 尚未关闭）。
7. **后续更新描述**：社区成员提供了原型验证数据（证明在 Incognito 窗口中 CDP 操作一切正常），并有贡献者提交了完整 PR #467。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #465] [Windows/DSH] Anti-debugging pages are unusable: observe fails with "observation document identity changed", plus other setup pitfalls
1. **标题**：[Windows/DSH] Anti-debugging pages are unusable: observe fails with "observation document identity changed", plus other setup pitfalls
2. **创建时间**：2026-10-18
3. **创建人**：SunYanbox
4. **原始问题的简要描述**：深度反馈了招聘类网站在反调试机制下的崩溃：CDP 挂载后页面检测到控制台监听并疯狂自刷新，导致 `observe` 无限报文档身份变更；此外总结了 Windows 限制、5 分钟空闲超时抹除未发送表单草稿等 7 大体验痛点。
5. **修复难度**：**高（High）**（涉及轻量级免挂载反调试探测、更精细的超时管理与双向协作状态保护）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：社区与维护者针对反调试轻量接入展开讨论，相关需求与 #454、#392、#456 深度呼应。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #462] [Process] Add structured issue forms for bug reports and feature requests
1. **标题**：[Process] Add structured issue forms for bug reports and feature requests
2. **创建时间**：2026-10-18
3. **创建人**：XY-code1
4. **原始问题的简要描述**：开源社区 Issue 模板目前偏自由文本，用户常缺少环境版本、OS 信息与复现步骤，提议在 `.github/ISSUE_TEMPLATE` 中引入结构化表单（Issue Forms）。
5. **修复难度**：**低（Low）**（纯 GitHub 配置文件添加）。
6. **是否已经有提交 PR**：**是**，[#464](https://github.com/Tencent/BrowserSkill/pull/464)（未合并）。
7. **后续更新描述**：包含多位开发者的讨论支持。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #461] Popper-style dropdown menus and message-box confirm buttons are unreachable (closed Shadow DOM)
1. **标题**：Popper-style dropdown menus and message-box confirm buttons are unreachable (closed Shadow DOM): absent from the accessibility tree, selectors match a hidden copy, no captureId for coordinate clicks
2. **创建时间**：2026-10-17
3. **创建人**：9999cccc133-netizen
4. **原始问题的简要描述**：企业级 SPA 组件库（如 `jx-ui`）中的浮动下拉菜单和确认弹窗渲染在闭合 Shadow DOM 或顶层 Popper 中，可访问性树（Accessibility Tree）完全丢失这些节点，导致 `observe` 无法赋予引用，普通选择器匹配到隐藏副本而无法点击。
5. **修复难度**：**高（High）**（需在 VOM/DOM 抓取层支持穿透 Shadow DOM，或在 CDP 层面增加基于像素视口坐标的后备兜底点击动作 `click_at(x, y)`）。
6. **是否已经有提交 PR**：**否**（[#436](https://github.com/Tencent/BrowserSkill/pull/436) 处理跨 Shadow Root 的输入事件，可能部分相关，未显式关联）。
7. **后续更新描述**：作者提供了非常详尽的复现场景与 4 种方案建议。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #456] browser session idle time too short. 5 minutes ? Make it longer or user configurable
1. **标题**：browser session idle time too short. 5 minutes ? Make it longer or user configurable
2. **创建时间**：2026-10-16
3. **创建人**：chriscentrumhl-sketch
4. **原始问题的简要描述**：默认 5 分钟的会话空闲超时时间过短，复杂长任务或用户在此期间进行人工思考/核对时，窗口会被 daemon 自动关闭，正在编辑的表单和状态瞬间丢失。
5. **修复难度**：**低（Low）**（调整默认超时时长，或向客户端透传可配置参数 `--session-idle`）。
6. **是否已经有提交 PR**：**是**，[#463](https://github.com/Tencent/BrowserSkill/pull/463)（未合并）。
7. **后续更新描述**：多名用户附议，认为至少应提供警示或可配置延长。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #454] [Feature] Quieter attach mode for pages with console-consumer anti-debugging (skip Runtime/Log domains)
1. **标题**：[Feature] Quieter attach mode for pages with console-consumer anti-debugging (skip Runtime/Log domains)
2. **创建时间**：2026-10-15
3. **创建人**：wlchen1102
4. **原始问题的简要描述**：很多国内商业站点通过定时检测 `console.log` 的耗时来判断是否开启了 DevTools。BrowserSkill 默认一律启用 `Runtime` 和 `Log` 域，触发了站点的反调试逻辑，希望提供“静默挂载”模式跳过这两个域。
5. **修复难度**：**中（Medium）**（需要在 `ChromiumCdp` 挂载逻辑中增加按需启用域的可选配置项）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：与 #465 属于同一底层机制问题。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #452] [Vivaldi] CDP detaches immediately: navigate/observe time out on Vivaldi, same setup works on Chrome
1. **标题**：[Vivaldi] CDP detaches immediately: navigate/observe time out on Vivaldi, same setup works on Chrome
2. **创建时间**：2026-10-14
3. **创建人**：sBaydin
4. **原始问题的简要描述**：在基于 Chromium 的 Vivaldi 浏览器上，扩展挂载 CDP 后会立刻被断开，导致 `navigate` 和 `observe` 超时失败，而在原生 Chrome 上完全正常。
5. **修复难度**：**高（High）**（Vivaldi 自身的标签页封装与多窗口管理有定制机制，需研究其调试器特有行为）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：提供了日志信息，正在等待进一步的 CDP 事件抓包。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #440] bsk fill cannot set date, time, datetime-local, month, or week inputs
1. **标题**：bsk fill cannot set date, time, datetime-local, month, or week inputs
2. **创建时间**：2026-10-14
3. **创建人**：Li-john1021
4. **原始问题的简要描述**：`bsk fill` 目前只允许 `text|search|tel|url|email|password|number` 这 7 种文本类型，当遇到日期时间类输入框（`date`、`time` 等）时，会被直接判定为 `target_not_fillable` 报错拒绝。
5. **修复难度**：**中（Medium）**（不能使用键盘模拟输入，需通过 JS 设置 `input.value` 并派发 `input`/`change` 事件）。
6. **是否已经有提交 PR**：**是**，[#443](https://github.com/Tencent/BrowserSkill/pull/443)（未合并）。
7. **后续更新描述**：提单者自己提交了 PR #443 完成了对这 5 类日期时间组件的支持。
8. **是否已经修复关闭**：**否**（Open，待合并）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #438] bsk fill / bsk press ignore the OOPIF session and type into the parent frame
1. **标题**：bsk fill / bsk press ignore the OOPIF session and type into the parent frame
2. **创建时间**：2026-10-14
3. **创建人**：Li-john1021
4. **原始问题的简要描述**：当输入框位于跨源 iframe（OOPIF）中时，`focus` 成功选中了子 frame 元素，但后续的 `fill` 和 `press` 却错误地向根 CDP Session 派发键盘事件，导致文字打在父页面上或报填入值不匹配。
5. **修复难度**：**中（Medium）**（需要保证输入事件遵循目标的 `cdpSessionId` 路由）。
6. **是否已经有提交 PR**：**是**，[#439](https://github.com/Tencent/BrowserSkill/pull/439)（未合并）。
7. **后续更新描述**：提单者提交了 PR #439 并补充了相关单元测试。
8. **是否已经修复关闭**：**否**（Open，待合并）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #423] [实验报告] DSH + Jev 多步协作：实验设计、真实模型测量与收益评估
1. **标题**：[实验报告] DSH + Jev 多步协作：实验设计、真实模型测量与收益评估
2. **创建时间**：2026-10-13
3. **创建人**：iuyo5678
4. **原始问题的简要描述**：关于多步骤 Agent 协作的详尽实验报告，包含真实模型的端到端耗时测量与收益分析。
5. **修复难度**：**无（文档/研究性质）**。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：作为项目长远功能迭代的技术输入保留。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #421] Fix: Bound local WebSocket connections and HTTP Upgrade timeout
1. **标题**：Fix: Bound local WebSocket connections and HTTP Upgrade timeout
2. **创建时间**：2026-10-13
3. **创建人**：AbelTomato
4. **原始问题的简要描述**：本地 WebSocket 连接缺少严格的并发连接上限约束与 HTTP Upgrade 超时释放机制，恶意或异常本地连接可能拖死端口。
5. **修复难度**：**中（Medium）**（在 daemon 的 ws 服务中增加超时守卫与连接数限制）。
6. **是否已经有提交 PR**：**是**，[#422](https://github.com/Tencent/BrowserSkill/pull/422)（未合并）。
7. **后续更新描述**：涉及 daemon 服务的安全性强化，修复 PR 待合并。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #420] [Bug] After a cdp_extension_access_denied failure and re-navigate, evaluate runs in a different tab of the same browser with no error
1. **标题**：[Bug] After a cdp_extension_access_denied failure and re-navigate, evaluate runs in a different tab of the same browser with no error
2. **创建时间**：2026-10-12
3. **创建人**：code-yeongyu
4. **原始问题的简要描述**：在发生 CDP 访问受限后重新导航，后续的 `evaluate` 会错误地在同一个浏览器的其他标签页中静默执行，破坏了标签页的执行上下文隔离。
5. **修复难度**：**高（High）**（涉及 CDP targetId 绑定失效后的状态清理与重置校验）。
6. **是否已经有提交 PR**：**是**，[#449](https://github.com/Tencent/BrowserSkill/pull/449)（未合并）。
7. **后续更新描述**：Agent 会在未借用、未确认的用户标签页中静默执行脚本，突破了"只能操作代理窗口和借用标签页"的边界；修复 PR 待合并。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P0**（排序依据见第二章）

---

### [Issue #418] Report viewport and element screenshots time out while blank-tab capture succeeds (0.3.2, macOS)
1. **标题**：Report viewport and element screenshots time out while blank-tab capture succeeds (0.3.2, macOS)
2. **创建时间**：2026-10-12
3. **创建人**：maxdata
4. **原始问题的简要描述**：在 macOS 上的复杂页面截取视口或元素截图会频繁超时，但空标签页截图却总能成功，说明底层截图渲染存在阻塞或尺寸计算卡死。
5. **修复难度**：**中（Medium）**（需排查截图超时预警与几何尺寸归一化逻辑）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：等待补充特定触发页面的 DOM 结构特征。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #409] [0.3.2] Extension WebSocket auth fails with invalid_authorization after successful /extension/authorize
1. **标题**：[0.3.2] Extension WebSocket auth fails with invalid_authorization after successful /extension/authorize (headless Chromium, same-machine daemon)
2. **创建时间**：2026-10-09
3. **创建人**：tanjiawenai-ai
4. **原始问题的简要描述**：在无头（Headless）Chromium 环境下，配对授权接口已返回成功，但随后的 WebSocket 升级握手却因 `invalid_authorization` 被拒绝。
5. **修复难度**：**中（Medium）**（涉及设备 token 的缓存一致性与握手时序竞争）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：推测与 headless 模式下的存储持久化延迟有关。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #402] Unauthenticated loopback daemon can control the browser extension
1. **标题**：Unauthenticated loopback daemon can control the browser extension
2. **创建时间**：2026-10-05
3. **创建人**：carfeii
4. **原始问题的简要描述**：在默认本地模式下，扩展仅依赖固定端口（`127.0.0.1:52800`）发起 WebSocket 连接，没有对 daemon 本身进行身份校验。本机任何非特权恶意进程若抢占该端口，即可随意控制扩展并注入执行任意 JS 代码。
5. **修复难度**：**高/架构级（High/Architecture）**（需要在本地引入受文件权限保护的一次性随机密钥或管道鉴权协议）。
6. **是否已经有提交 PR**：**是**，[#424](https://github.com/Tencent/BrowserSkill/pull/424)–[#432](https://github.com/Tencent/BrowserSkill/pull/432)（共 9 个，均为草稿）（本地配对认证草稿系列，PR 正文未显式关联本 Issue）。
7. **后续更新描述**：作者提出了基于受限文件读写随机凭据的改进架构方案。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P0**（排序依据见第二章）

---

### [Issue #401] Installers execute release binaries when integrity metadata is missing
1. **标题**：Installers execute release binaries when integrity metadata is missing
2. **创建时间**：2026-10-05
3. **创建人**：carfeii
4. **原始问题的简要描述**：`install.sh` / `install.ps1` 在下载发布二进制时，若缺失校验和元数据，依然会直接执行二进制程序，存在供应链完整性安全隐患。
5. **修复难度**：**低（Low）**（修改安装脚本，强制要求哈希比对通过方可执行）。
6. **是否已经有提交 PR**：**是**，[#400](https://github.com/Tencent/BrowserSkill/pull/400)（未合并）。
7. **后续更新描述**：缺失 version.json、校验条目或本机缺少 sha 工具时，安装脚本都会放行；修复 PR 待合并。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #396] doctor's "local changes detected" hint puts the destructive option last
1. **标题**：doctor's "local changes detected" hint puts the destructive option last
2. **创建时间**：2026-10-05
3. **创建人**：galaxy42948
4. **原始问题的简要描述**：`bsk doctor` 提示“检测到本地更改”时，将覆盖恢复选项放在最后，且表述容易引起歧义。
5. **修复难度**：**低（Low）**（CLI 文案顺序与提示优化）。
6. **是否已经有提交 PR**：**是**，[#399](https://github.com/Tencent/BrowserSkill/pull/399)（未合并）。
7. **后续更新描述**：建议优化 UX 交互顺序。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #395] Regression: extension does not reconnect after a manual daemon restart (logs stay silent for 11+ minutes)
1. **标题**：Regression: extension does not reconnect after a manual daemon restart (logs stay silent for 11+ minutes)
2. **创建时间**：2026-10-05
3. **创建人**：galaxy42948
4. **原始问题的简要描述**：在 Windows + Edge 环境下手动重启 daemon 后，扩展在长达 11 分钟内没有任何重连动作，日志完全静默，直到用户手动开关扩展弹窗才恢复。
5. **修复难度**：**高（High）**（涉及 MV3 Service Worker 的休眠与 `chrome.alarms` 定时保活恢复机制在系统长时间休眠后的边界情况）。
6. **是否已经有提交 PR**：**是**，[#460](https://github.com/Tencent/BrowserSkill/pull/460)（未合并）。
7. **后续更新描述**：社区成员与作者进行了深度长日志分析，提交了 PR #460 增加专属诊断工具用于捕捉复现证据。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #392] [Enhancement] `bsk daemon start`: name the job that blocks breakaway — Windows 11 nested jobs make the current error misleading
1. **标题**：[Enhancement] `bsk daemon start`: name the job that blocks breakaway — Windows 11 nested jobs make the current error misleading
2. **创建时间**：2026-10-03
3. **创建人**：JePenseDoncJeSuis
4. **原始问题的简要描述**：Windows 11 引入了嵌套作业对象（Nested Jobs），导致脱离错误信息 `os error 5` 具有误导性，希望在报错中明确指明是哪个 Job 阻碍了脱离。
5. **修复难度**：**中（Medium）**（调用 Windows 原生 Job 查询 API 改进错误诊断）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：为开发者提供了在嵌套沙盒中运行的配置线索。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #391] Control overlay repaints the viewport every frame, and observe leaves the Accessibility domain enabled (GPU/CPU during sessions)
1. **标题**：Control overlay repaints the viewport every frame, and observe leaves the Accessibility domain enabled (GPU/CPU during sessions)
2. **创建时间**：2026-10-02
3. **创建人**：code-yeongyu
4. **原始问题的简要描述**：控制遮罩底层的呼吸灯 CSS 动画导致视口每帧都在重绘，且 `observe` 操作结束后没有禁用 Accessibility 域，导致在任务会话期间 GPU/CPU 占用偏高。
5. **修复难度**：**中（Medium）**（将动画移出主层/改用合成层渲染，并在观察完成后适时停用 Accessibility 域）。
6. **是否已经有提交 PR**：**是**，[#408](https://github.com/Tencent/BrowserSkill/pull/408)（未合并）。
7. **后续更新描述**：性能优化提议，获得维护者关注。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #390] [Bug] dsh-plugin skill: the injection-warning sentence added for #286 is itself a prompt-injection match, so the skill body gets blocked
1. **标题**：[Bug] dsh-plugin skill: the injection-warning sentence added for #286 is itself a prompt-injection match, so the skill body gets blocked
2. **创建时间**：2026-10-02
3. **创建人**：19north
4. **原始问题的简要描述**：在 #286 中为防止 Prompt 注入而增加的安全警示语句，在 DSH 中恰好被大模型的安全过滤规则误判为注入行为本身，导致整个 Skill 内容被拦截。
5. **修复难度**：**低（Low）**（调整安全引导句式，避免触发模型的安全拦截黑名单）。
6. **是否已经有提交 PR**：**是**，[#394](https://github.com/Tencent/BrowserSkill/pull/394)（未合并）、[#416](https://github.com/Tencent/BrowserSkill/pull/416)（未合并）。
7. **后续更新描述**：被拦截的是 dsh-defend 守卫，症状是 Skill 正文被静默屏蔽；修复 PR 待合并。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #388] RFC: unify the Rust-TypeScript protocol contract and require complete tool policies
1. **标题**：RFC: unify the Rust-TypeScript protocol contract and require complete tool policies
2. **创建时间**：2026-10-01
3. **创建人**：NianJiuZst
4. **原始问题的简要描述**：提议统一 Rust 端协议定义与 TypeScript 扩展端协议契约，强制实现完整的工具级权限策略（Tool Policies）。
5. **修复难度**：**高/架构级（High/Architecture）**（涉及双端通信协议核心框架的重构与 Schema 校验机制升级）。
6. **是否已经有提交 PR**：**是**，[#389](https://github.com/Tencent/BrowserSkill/pull/389)（未合并）。
7. **后续更新描述**：多位核心开发者参与了协议架构设计的论证。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #386] [Bug] A session is reclaimed mid-use and the borrowed tab's page state is lost, with no warning
1. **标题**：[Bug] A session is reclaimed mid-use and the borrowed tab's page state is lost, with no warning
2. **创建时间**：2026-10-01
3. **创建人**：lmliheng
4. **原始问题的简要描述**：在借用标签页执行长耗时任务时，会话因空闲检测误判在中途被自动回收，借用标签页里的页面状态（如未保存的数据）在毫无警告的情况下直接丢失。
5. **修复难度**：**中（Medium）**（需要借用标签页在会话中断前安全归还，并在回收前给出明确超时提醒）。
6. **是否已经有提交 PR**：**是**，[#457](https://github.com/Tencent/BrowserSkill/pull/457)（未合并）。
7. **后续更新描述**：提交者半填的 30 个字段表单（约 45 分钟工作）被回收清空，原因只记录在 daemon 日志里；用户手动操作不会刷新空闲计时。与 #456 同源。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #385] [Bug] upload: a missing "Allow access to file URLs" permission costs three failed attempts before it is reported
1. **标题**：[Bug] upload: a missing "Allow access to file URLs" permission costs three failed attempts before it is reported
2. **创建时间**：2026-10-01
3. **创建人**：lmliheng
4. **原始问题的简要描述**：执行 `bsk upload` 时，如果用户没有在扩展管理页开启“允许访问文件网址”，会盲目重试 3 次失败后才报错，耗时漫长且提示不直观。
5. **修复难度**：**低（Low）**（在首次执行前快速预检扩展权限，不满足则立刻快速失败并提示）。
6. **是否已经有提交 PR**：**是**，[#415](https://github.com/Tencent/BrowserSkill/pull/415)（未合并）。
7. **后续更新描述**：待增加针对 file 协议权限的前置检查。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #383] [extension] add firefox support
1. **标题**：[extension] add firefox support
2. **创建时间**：2026-10-01
3. **创建人**：lin1005q
4. **原始问题的简要描述**：社区请求支持 Firefox 浏览器。
5. **修复难度**：**高/架构级（High/Architecture）**（BrowserSkill 核心依赖 Chromium CDP 协议与 `chrome.debugger`，Firefox 原生不支持完整的 CDP，需要采用 WebDriver BiDi 方案适配）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：暂无维护者明确回复（未核实到相关说明）。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #376] 自动更新在下载期间出现活动会话后仍进入安装阶段
1. **标题**：自动更新在下载期间出现活动会话后仍进入安装阶段
2. **创建时间**：2026-09-30
3. **创建人**：MakerFlyFly
4. **原始问题的简要描述**：daemon 的自动更新机制若在二进制下载期间突然有新会话启动，不会中止更新流程，依然强行进入安装阶段，导致正在运行的浏览器会话被粗暴掐断。
5. **修复难度**：**中（Medium）**（在安装交接前增加“是否存在活跃会话”的原子锁判断，有活跃会话则推迟安装）。
6. **是否已经有提交 PR**：**是**，[#377](https://github.com/Tencent/BrowserSkill/pull/377)（未合并）。
7. **后续更新描述**：核心升级逻辑需补充状态机前置校验，修复 PR 待合并。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #359] [Feature] Give agents control over JS dialogs (confirm/prompt/beforeunload): dismiss/text/status instead of forced auto-accept
1. **标题**：[Feature] Give agents control over JS dialogs (confirm/prompt/beforeunload): dismiss/text/status instead of forced auto-accept
2. **创建时间**：2026-09-27
3. **创建人**：Wraient
4. **原始问题的简要描述**：目前扩展对所有弹窗（alert/confirm/prompt/beforeunload）一律强制自动接受（auto-accept），Agent 无法获知弹窗文本，也无法测试取消（dismiss）逻辑。
5. **修复难度**：**中（Medium）**（需通过 CDP `Page.javascriptDialogOpening` 捕获事件，并暴露 `dialog` 工具给 Agent 控制）。
6. **是否已经有提交 PR**：**是**，[#378](https://github.com/Tencent/BrowserSkill/pull/378)（未合并）、[#379](https://github.com/Tencent/BrowserSkill/pull/379)（未合并）。
7. **后续更新描述**：提出了弹窗控制命令的设计语法建议。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #337] [Feature] Please provide `bsk daemon install-autostart` (and document the 10-minute idle exit)
1. **标题**：[Feature] Please provide `bsk daemon install-autostart` (and document the 10-minute idle exit)
2. **创建时间**：2026-09-24
3. **创建人**：zczsw123
4. **原始问题的简要描述**：希望提供自启动安装命令（如注册为 Windows 服务或 macOS launchd），避免每次因 10 分钟空闲自动退出后重新等待拉起。
5. **修复难度**：**中（Medium）**（实现各操作系统的服务注册辅助命令）。
6. **是否已经有提交 PR**：**是**，[#397](https://github.com/Tencent/BrowserSkill/pull/397)（未合并）。
7. **后续更新描述**：文档已补充了部分沙盒运行指引。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #335] LLM agents cannot inspect the BrowserSkill debug console
1. **标题**：LLM agents cannot inspect the BrowserSkill debug console
2. **创建时间**：2026-09-24
3. **创建人**：pleabargain
4. **原始问题的简要描述**：Agent 无法主动查询扩展内置的 Debug Console，使得在页面报错时 Agent 缺少第一手上下文日志。
5. **修复难度**：**中（Medium）**（通过 `console` / `debug` 工具向 Agent 输出结构化排查数据）。
6. **是否已经有提交 PR**：**是**，[#356](https://github.com/Tencent/BrowserSkill/pull/356)（未合并）。
7. **后续更新描述**：后续版本已部分强化了 `bsk debug` 功能，本 Issue 追踪全面透传。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #334] Click action returns “authorization channel closed” in BSK session BrowserSkill extension 0.3.1; protocol 1.3
1. **标题**：Click action returns “authorization channel closed” in BSK session BrowserSkill extension 0.3.1; protocol 1.3
2. **创建时间**：2026-09-24
3. **创建人**：pleabargain
4. **原始问题的简要描述**：执行点击操作时偶发报错 `authorization channel closed`，通信通道异常断开导致操作失败。
5. **修复难度**：**中（Medium）**（排查 WebSocket 帧传输中的心跳与重连中断时序）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：排查表明可能与远程/复杂扩展权限拦截有关。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #331] 希望添加直接使用浏览器，这个“借用”机制有时候很没必要啊。
1. **标题**：希望添加直接使用浏览器，这个“借用”机制有时候很没必要啊。
2. **创建时间**：2026-09-23
3. **创建人**：NECONIHAO
4. **原始问题的简要描述**：用户认为每次都需要弹窗确认“借用”繁琐，希望可以直接接管当前已有浏览器的标签页。
5. **修复难度**：**低（Low）**（产品功能认知问题；其实扩展设置中已提供“借用标签页前确认”关闭开关）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：未核实到维护者回复；扩展设置中已有"借用标签页前确认"开关，可满足该诉求。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #279] Session does not auto-disconnect and cannot reuse an already-open tab/window | session 不会自动断开，且不能复用已打开页签
1. **标题**：Session does not auto-disconnect and cannot reuse an already-open tab/window | session 不会自动断开，且不能复用已打开页签
2. **创建时间**：2026-09-18
3. **创建人**：xiaoyangxiaolei214
4. **原始问题的简要描述**：提出能否不要每次新建窗口，而是复用已开的页签；同时反馈了会话断开体验问题。
5. **修复难度**：**高/架构级（High/Architecture）**（与 #243、#306 共享窗口会话密切相关）。
6. **是否已经有提交 PR**：**是**，[#332](https://github.com/Tencent/BrowserSkill/pull/332)（未合并）。
7. **后续更新描述**：持续跟进跨标签页复用方案。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #277] Stuck 'Agent is controlling' overlay blocks all real clicks and makes bsk upload fail (extension reload required)
1. **标题**：Stuck 'Agent is controlling' overlay blocks all real clicks and makes bsk upload fail (extension reload required)
2. **创建时间**：2026-09-18
3. **创建人**：zzhoujiawei
4. **原始问题的简要描述**：在发生人工协助中断或异常后，页面上的 `Agent 正在控制` 遮罩卡住无法消失，永久阻断了页面所有点击和拖拽上传，只能手动重载扩展。（**注**：与用户本次测试遇到的“拖拽后遮罩残留”高度呼应）。
5. **修复难度**：**高（High）**（涉及扩展 Content Script 覆盖层全生命周期状态机重构与清理通知可靠性）。
6. **是否已经有提交 PR**：**是**，[#284](https://github.com/Tencent/BrowserSkill/pull/284)（已合并）、[#299](https://github.com/Tencent/BrowserSkill/pull/299)（已合并）（均已合并但问题未根治，目前没有进行中的 PR）。
7. **后续更新描述**：提单者补充了在 Bilibili 等网站下的深层次复现证据，维护者仍在持续完善清理路径。
8. **是否已经修复关闭**：**否**（Reopened，持续跟踪）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #273] Local WebSocket daemon accepts commands from any browser extension, not just BrowserSkill's own
1. **标题**：Local WebSocket daemon accepts commands from any browser extension, not just BrowserSkill's own
2. **创建时间**：2026-09-17
3. **创建人**：carfeii
4. **原始问题的简要描述**：daemon 的 WebSocket 来源校验只要满足 `chrome-extension://` 结构即放行，未能严格锁定自身扩展的特有 ID，存在被第三方扩展冒充连接的风险。
5. **修复难度**：**中（Medium）**（固化或配置扩展 ID 白名单）。
6. **是否已经有提交 PR**：**是**，[#274](https://github.com/Tencent/BrowserSkill/pull/274)（已关闭未合并）、[#363](https://github.com/Tencent/BrowserSkill/pull/363)（未合并）、[#455](https://github.com/Tencent/BrowserSkill/pull/455)（未合并）。
7. **后续更新描述**：评论指出第三方扩展可抢先注册为唯一浏览器，向 Agent 返回伪造的页面结果，或制造"多浏览器在线"导致拒绝服务。本地 v0.3.3 代码中 `origin_allowed` 仍只校验 ID 格式，问题仍存在。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P0**（排序依据见第二章）

---

### [Issue #265] `bsk doctor` hangs indefinitely when no browser extension is connected (Windows, agent context)
1. **标题**：`bsk doctor` hangs indefinitely when no browser extension is connected (Windows, agent context)
2. **创建时间**：2026-09-16
3. **创建人**：i-iooi-i
4. **原始问题的简要描述**：在 Windows 上未连接扩展时运行 `bsk doctor` 会无限挂起，而不是在固定超时（如 5s/35s）后打印失败项。
5. **修复难度**：**中（Medium）**（修复 IPC 超时定时器与管道异步读取逻辑）。
6. **是否已经有提交 PR**：**是**，[#275](https://github.com/Tencent/BrowserSkill/pull/275)（未合并）。
7. **后续更新描述**：收集 Windows 上管道超时的特异行为中。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #257] 使用360极速浏览器，唤起的窗口都是一片灰蒙蒙的，没有标题也没有内容
1. **标题**：使用360极速浏览器，唤起的窗口都是一片灰蒙蒙的，没有标题也没有内容
2. **创建时间**：2026-09-15
3. **创建人**：Maozai-Teng
4. **原始问题的简要描述**：360 极速浏览器虽为 Chromium 内核，但在创建 Agent 独立窗口时渲染空白异常。
5. **修复难度**：**中（Medium）**（双核浏览器或改版 Chromium 对无头/独立窗口 API 的兼容性问题）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：建议用户在 Chrome 或 Edge 上使用官方支持版本。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #246] browser skill chrome extension not working [WSTransport] disconnect during connect
1. **标题**：browser skill chrome extension not working [WSTransport] disconnect during connect
2. **创建时间**：2026-09-15
3. **创建人**：pleabargain
4. **原始问题的简要描述**：扩展连接报 `[WSTransport] disconnect during connect`，握手未完成即被重置。
5. **修复难度**：**中（Medium）**。
6. **是否已经有提交 PR**：**是**，[#294](https://github.com/Tencent/BrowserSkill/pull/294)（未合并）。
7. **后续更新描述**：通常由于端口不匹配或 daemon 未处于监听状态。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #243] Feature request: option to open the Agent Window as tabs inside the current window (Arc-friendly)
1. **标题**：Feature request: option to open the Agent Window as tabs inside the current window (Arc-friendly) | 支持在当前窗口内以标签页方式打开 Agent Window
2. **创建时间**：2026-09-14
3. **创建人**：syanbo
4. **原始问题的简要描述**：Arc 等现代化浏览器使用 Space 管理标签页，新开独立窗口会变成孤立窗口。强烈希望支持在当前窗口内以标签页/标签组形式打开 Agent Window。（**注**：完全契合用户今天问到的“能否合并进已有窗口”）。
5. **修复难度**：**高/架构级（High/Architecture）**（涉及视口缩放、激活态争抢、生命周期绑定的全面改造）。
6. **是否已经有提交 PR**：**是**，[#306](https://github.com/Tencent/BrowserSkill/pull/306)（草稿）。
7. **后续更新描述**：开发人员提交了共享窗口的原型实现，涉及复杂的安全与焦点权衡，仍在架构评估中。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #219] passing the Chrome profile directly to the large language model, and the browser skill is ignoring the profile name on starting chrome
1. **标题**：passing the Chrome profile directly to the large language model, and the browser skill is ignoring the profile name on starting chrome
2. **创建时间**：2026-09-10
3. **创建人**：pleabargain
4. **原始问题的简要描述**：大模型无法直接指定 Chrome 系统的原生 Profile 目录名，而是依赖 BrowserSkill 内部的实例名，导致配置容易混淆。
5. **修复难度**：**低（Low）**（文档已在 `docs/browser-profiles.md` 明确了实例 Label 映射机制）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：解答了项目不主动读取 Chrome 内部 Profile 路径的设计初衷。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #218] Windows: bsk daemon start auto-detached process exits immediately, extension cannot connect
1. **标题**：Windows: bsk daemon start auto-detached process exits immediately, extension cannot connect
2. **创建时间**：2026-09-10
3. **创建人**：habadog1203
4. **原始问题的简要描述**：Windows 上后台脱离启动的 daemon 进程被随父进程树一同杀死，导致扩展无法连接。
5. **修复难度**：**高（High）**（Windows 平台进程组与作业脱离经典问题）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：已在 docs 中指导使用 `--foreground` 替代。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #216] browserskill is opening up browsers and then leaving them open and doing no work in them!
1. **标题**：browserskill is opening up browsers and then leaving them open and doing no work in them!
2. **创建时间**：2026-09-10
3. **创建人**：pleabargain
4. **原始问题的简要描述**：反馈 Agent 启动了浏览器窗口但没有执行任何后续工作就闲置停留。
5. **修复难度**：**低（Low）**（通常是 Agent 没有在失败时调用 `session stop`，或 Agent 模型未遵循 Skill 说明）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：强化了 Skill 提示词中对“必须执行 session stop”的强制约束。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #185] bsk 在 Windows 上的两个会话可靠性问题：命令刚返回就报 unfinished command，以及 session stop 无法强制终止卡死命令
1. **标题**：bsk 在 Windows 上的两个会话可靠性问题：命令刚返回就报 unfinished command，以及 session stop 无法强制终止卡死命令、只能重启 daemon
2. **创建时间**：2026-09-05
3. **创建人**：lbdmxhs
4. **原始问题的简要描述**：Windows 平台执行命令返回的微小时间差内，下一个命令会撞上 `unfinished command` 串行锁；且命令卡死时 `session stop` 无法强杀，只能整杀 daemon。
5. **修复难度**：**高（High）**（涉及单会话 FIFO 命令队列与强制丢弃/清理超时设计）。
6. **是否已经有提交 PR**：**是**，[#419](https://github.com/Tencent/BrowserSkill/pull/419)（未合并）。
7. **后续更新描述**：DSH 插件的后台截图会占用会话命令槽，加剧了该问题；已有用户在 Vivaldi + bsk 0.3.3 上复现。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P1**（排序依据见第二章）

---

### [Issue #140] Feature request: correlate recorded steps with the network requests they triggered
1. **标题**：Feature request: correlate recorded steps with the network requests they triggered
2. **创建时间**：2026-08-25
3. **创建人**：streatxu0314
4. **原始问题的简要描述**：希望在操作录制中，将录制的交互动作与对应的网络请求关联起来。
5. **修复难度**：**中（Medium）**。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：网站调试（Website Debugging）功能已部分实现该关联，正在考虑反哺给录制模块。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #132] [Feature Request] 多任务并发时增加冲突预检（session 混用 / 同域登录态冲突检测）
1. **标题**：[Feature Request] 多任务并发时增加冲突预检（session 混用 / 同域登录态冲突检测）
2. **创建时间**：2026-08-23
3. **创建人**：xiyanjun
4. **原始问题的简要描述**：多个 Agent 任务并发时共用同一个域的登录态可能发生数据覆盖，提议在会话启动时增加预检冲突警告。
5. **修复难度**：**中（Medium）**。
6. **是否已经有提交 PR**：**是**，[#357](https://github.com/Tencent/BrowserSkill/pull/357)（未合并）。
7. **后续更新描述**：与 #466（无痕独立会话）形成互补解决方案。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P3**（排序依据见第二章）

---

### [Issue #129] observe/snapshot/navigate fail with "Cannot access a chrome-extension:// URL of different extension" when Agent Window tab is born on an extension options page
1. **标题**：observe/snapshot/navigate fail with "Cannot access a chrome-extension:// URL of different extension" when Agent Window tab is born on an extension options page
2. **创建时间**：2026-08-22
3. **创建人**：nextonebug
4. **原始问题的简要描述**：当代理窗口首个标签页被创建在第三方扩展页面（`chrome-extension://`）时，CDP 权限会被 Chrome 安全机制强制拒绝，导致后续导航彻底锁死。
5. **修复难度**：**低（Low）**（创建窗口时确保强制导航至 `about:blank` 即可解开）。
6. **是否已经有提交 PR**：**是**，[#358](https://github.com/Tencent/BrowserSkill/pull/358)（未合并）。
7. **后续更新描述**：代码已部分加入 `about:blank` 保护，本 Issue 关注特殊初始状态。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P2**（排序依据见第二章）

---

### [Issue #94] Agent-in-the-Loop Recording：让录制过程反向借力 Agent 的智能
1. **标题**：Agent-in-the-Loop Recording：让录制过程反向借力 Agent 的智能
2. **创建时间**：2026-08-17
3. **创建人**：shnpd
4. **原始问题的简要描述**：提议在人工录制操作时，引入 Agent 动态纠错与实时语义打标。
5. **修复难度**：**高/架构级（High/Architecture）**（全新产品功能）。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：高级交互讨论。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

### [Issue #1] 「BrowserSkill」官方社群｜Official Community
1. **标题**：「BrowserSkill」官方社群｜Official Community
2. **创建时间**：2026-06-24
3. **创建人**：iAstro
4. **原始问题的简要描述**：官方交流讨论区置顶 Issue。
5. **修复难度**：**无（社群公告）**。
6. **是否已经有提交 PR**：**否**。
7. **后续更新描述**：用于用户答疑与社群互动。
8. **是否已经修复关闭**：**否**（Open）。
9. **优先级**：**P4**（排序依据见第二章）

---

## 四、已解决与关闭代表性 Issue 精选分析（Closed Issues）

项目共闭环修复关闭了 **107 个 Issue**，以下挑选最具架构价值、近期刚闭环的代表性 Issue 详加分析：

---

### [Issue #441] bsk navigate exits 0 when --timeout expires, so agents treat a stuck load as success
1. **标题**：bsk navigate exits 0 when --timeout expires, so agents treat a stuck load as success
2. **创建时间**：2026-10-14
3. **创建人**：Li-john1021
4. **原始问题描述**：`bsk navigate` 在到达 `--timeout` 超时退出时，错误地返回了退出码 0，导致 AI Agent 将卡死未加载完的页面误判为导航成功并盲目继续执行。
5. **修复难度**：**中（Medium）**。
6. **是否已提交 PR**：**是**，关联 PR [#442](https://github.com/Tencent/BrowserSkill/pull/442)（已合并）。
7. **后续更新描述**：合并了 PR #442，规范了在导航超时时返回退出码 4，并在 DSH 插件中对导航超时场景进行了会话保留与状态保护。
8. **是否已修复关闭**：**是（已关闭并随 0.3.3 发布）**。

---

### [Issue #406] Element-level conditional wait (visible / hidden / attached / detached)
1. **标题**：Element-level conditional wait (visible / hidden / attached / detached)
2. **创建时间**：2026-10-10
3. **创建人**：klren0312
4. **原始问题描述**：过去 Agent 遇到动态渲染页面只能靠 `wait-ms` 盲等，极易出现时序竞争或等待过久，需要支持基于元素状态（可见/隐藏/已挂载/已解绑）的条件等待。
5. **修复难度**：**中（Medium）**。
6. **是否已提交 PR**：**是**，关联 PR [#407](https://github.com/Tencent/BrowserSkill/pull/407)（已合并）。
7. **后续更新描述**：新增了 `bsk wait-for-element` 命令并补齐了 DSH 对应的工具支持，发布于 0.3.3。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #398] Content script requests a stylesheet that is never emitted: chrome-extension://invalid/ net::ERR_FAILED on every page
1. **标题**：Content script requests a stylesheet that is never emitted: chrome-extension://invalid/ net::ERR_FAILED on every page
2. **创建时间**：2026-10-09
3. **创建人**：fomalhaut1998
4. **原始问题描述**：WXT 构建配置导致内容脚本在每个页面注入时都试图加载一个无效的 CSS 文件，控制台报 `net::ERR_FAILED` 脏日志。
5. **修复难度**：**低（Low）**。
6. **是否已提交 PR**：**是**（已合并）。
7. **后续更新描述**：清理了 `wxt.config.ts` 中的无效资源注入。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #364 & #373] [dsh-plugin] 0.3.1 is refused on DeepSeek Harness 0.2.0-rc.1 — peers "^0.1.5-rc.3" cannot match 0.2.x
1. **标题**：[dsh-plugin] 0.3.1 is refused on DeepSeek Harness 0.2.0-rc.1 — peers "^0.1.5-rc.3" cannot match 0.2.x
2. **创建时间**：2026-09-29
3. **创建人**：Han-Yao94 / imroc
4. **原始问题描述**：DSH 宿主升级至 0.2 系列后，插件的 npm peerDependencies 限制严格，导致在 DSH 0.2 宿主上被直接拒绝加载。
5. **修复难度**：**中（Medium）**。
6. **是否已提交 PR**：**是**（已合并）。
7. **后续更新描述**：在 `package.json` 中将 peerDependencies 放宽适配 `^0.1.5-rc.3 || ^0.2.0-rc.1`，并更新了客户端运行时接口。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #79] feat: add video recording capability (bsk video command)
1. **标题**：feat: add video recording capability (bsk video command) / 给 bsk 增加录制视频的能力
2. **创建时间**：2026-08-10
3. **创建人**：BB-fat
4. **原始问题描述**：Agent 执行复杂页面操作时，用户希望有全程视频证据回放，以便定位错误或归档。
5. **修复难度**：**高（High）**。
6. **是否已提交 PR**：**是**，关联 PR [#412](https://github.com/Tencent/BrowserSkill/pull/412) 等。
7. **后续更新描述**：在扩展中利用 Chrome Offscreen API 与 `mediabunny` 实现了无声 MP4 录制，配合 CLI `bsk video` 命令，已在 0.3.3 正式上线。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #70] Feature Request: 支持文件上传和下载命令 (DOM.setFileInputFiles / Page.setDownloadBehavior)
1. **标题**：Feature Request: 支持文件上传和下载命令 (DOM.setFileInputFiles / Page.setDownloadBehavior)
2. **创建时间**：2026-08-10
3. **创建人**：cherishorz
4. **原始问题描述**：原生浏览器不支持 Agent 直接将宿主本地文件放入网页上传框，也不支持自动接管文件下载并归档。
5. **修复难度**：**高（High）**。
6. **是否已提交 PR**：**是**（已合并）。
7. **后续更新描述**：架构上确立了严格的文件安全边界——扩展不接触宿主路径，由 daemon 完成中转暂存，已实现 `upload` 和 `download`。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #50] Feature Request: 支持 Agent 通过 bsk 操作远程浏览器 | Support driving a remote browser via bsk
1. **标题**：Feature Request: 支持 Agent 通过 bsk 操作远程浏览器 | Support driving a remote browser via bsk
2. **创建时间**：2026-08-01
3. **创建人**：BB-fat
4. **原始问题描述**：当 Agent 运行在云端服务器时，希望能直接连接并操作开发者本地电脑上的浏览器。
5. **修复难度**：**高/架构级（High/Architecture）**。
6. **是否已提交 PR**：**是**（已合并）。
7. **后续更新描述**：设计了基于 WSS + 一次性配对码 + 设备长效凭据机制的远程连接通道，浏览器主动反向连接服务器，彻底免除用户本地开放端口的要求。
8. **是否已修复关闭**：**是（已关闭）**。

---

### [Issue #44] 用户在外部点击链接时新 tab 会落入 Agent Window
1. **标题**：用户在外部点击链接时新 tab 会落入 Agent Window
2. **创建时间**：2026-07-28
3. **创建人**：shnpd
4. **原始问题描述**：如果 Agent Window 恰好处于前台或最后激活状态，用户在微信/Slack/外部打开的网页链接会被 Chrome 错误放入 Agent 窗口中，造成页面混淆。
5. **修复难度**：**中（Medium）**。
6. **是否已提交 PR**：**是**，关联 PR [#447](https://github.com/Tencent/BrowserSkill/pull/447)。
7. **后续更新描述**：在 `window-routing.ts` 中实现了“误入分流机制”，在标签页创建时自动将其移回用户原本的普通窗口中。
8. **是否已修复关闭**：**是（已关闭）**。

---

### 更多已关闭历史 Issue 索引（精选代表列表）
- **#458** `[Bug] Windows: badcase scaffold fails when TEMP and repo are on different drives` (关闭于 2026-10-20)
- **#444** `[dsh plugin 0.3.2] All six browser_* tools fail to register due to name collision` (关闭于 2026-10-14, PR #446 统一重命名为 `bsk_*`)
- **#387** `[Bug] A global flag before subcommand fails on stderr with empty stdout` (关闭于 2026-10-21)
- **#380** `You must add the 'storage' permission to your manifest to use 'wxt/storage'` (关闭于 2026-09-30)
- **#367** `HTML 正文脱敏未解码 input 属性中的字符引用` (关闭于 2026-09-29)
- **#349** `[Bug] DOM double-click sends only the second click` (关闭于 2026-09-27)
- **#348** `[Bug] Download cancellation reports effect_state none` (关闭于 2026-09-27)
- **#342** `record stop fails and loses recording when tab with blob: URL was opened` (关闭于 2026-09-26)
- **#336** `[Bug] Windows auto-update replaces binary but never restarts daemon` (关闭于 2026-09-29)
- **#321** `[Bug] request-help 的 url_matches 可用回溯正则阻塞扩展后台线程` (关闭于 2026-09-27, 引入 `re2js`)
- **#268** `[Bug] Windows: auto-spawned daemon dies with process tree` (关闭于 2026-09-20)
- **#242** `bsk click silently reports success in background window` (关闭于 2026-09-26)
- **#222** `需要基础的响应体、响应头、POST 数据等返回方便 agent 排查问题` (关闭于 2026-09-23)
- **#170** `扩展协议 v1.1，daemon 协议 v1.0。怎么解决?` (关闭于 2026-09-02)
- **#114** `Feature Request: 浏览器扩展支持配置 daemon 端口` (关闭于 2026-09-10)
- **#75** `Windows named-pipe IPC unreachable when username contains an apostrophe` (关闭于 2026-08-12)
- **#26** `Feature Request: Add --no-focus flag to bsk session start` (关闭于 2026-08-12)
- **#2** `Feature request: read console logs & network activity` (关闭于 2026-07-07)

---

## 五、核心系统痛点与技术建议专题分析

结合用户本地实测过程中的发现，以及 GitHub Issue 追踪数据的深度比对，以下三大结构性问题最为关键：

### 1. 标签页拖拽与覆盖层（Overlay）状态机残留缺陷
- **复现机制**：当用户将 Agent Window 中的唯一标签页手动拖入普通窗口组时，原窗口被 Chrome 自动销毁，触发 `onRemoved` 事件使 daemon 移除了会话。但由于扩展未监听 `tabs.onAttached`，导致脱离原窗口的网页没有接收到覆盖层隐藏指令，`Agent controlling` 永久卡在页面上并拦截所有鼠标点击。
- **关联 Issue**：这与 **[Issue #277]** 的表现完全一致（该 Issue 此前尝试合并过两个 PR，但随后因复现而再次 Reopen）。
- **优化方案**：在 `apps/extension/src/entrypoints/background.ts` 中增补 `chrome.tabs.onAttached` 监听；当标签页附着至非 Agent Window 时，主动下发 `mode: "hidden"` 报文。

### 2. 独立窗口（Agent Window）与共享窗口（Shared Window）之争
- **用户直觉**：“为什么不能直接在我已有窗口的标签页里操作？”
- **架构权衡**：
  - 维持独立窗口的原因是：Chrome 视口缩放（`window_resize`）、原生弹窗聚焦、激活标签页判定均绑定在窗口（Window）维度。
  - 但随着用户对 Arc、垂直标签页、标签组管理体验的要求提升（参见 **[Issue #243]** 与 **[Issue #279]**），独立窗口方案极易造成打扰和游离感。
  - 项目目前已在内部探索原型（参见 PR #306），未来的演进方向是将沙盒边界从“窗口”下沉为“标签页组”。

### 3. 会话自动回收机制（Idle Timeout）与工作保护
- **痛点**：当前会话默认 5 分钟空闲（**[Issue #456]**、**[Issue #386]**、**[Issue #465]**）会自动注销会话并销毁标签页，导致用户在人机协作填表或长思考时，未保存的工作草稿彻底丢失。
- **优化方案**：会话回收时应将 Agent 独占标签页“解绑挂起”为普通标签页保留在窗口中，而非直接调用 `tabs.remove`，确保用户界面上的草稿数据不丢失。
