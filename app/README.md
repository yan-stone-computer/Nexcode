# NexCode 应用源码

本地优先的开源智能体工作台。

NexcoreWork 把模型接入、任务执行、文件工作区、知识库、长期记忆、工作流和电脑控制收进一台自己的电脑里。它面向的不是一次问答，而是能观察、能操作、能验证、能留下证据的长任务。

这里是 NexCode 3.0.0 的应用源码。工具源码和官网见[仓库首页](../README.md)。

## 为什么是 NexcoreWork

把大模型真正放进日常工作，通常会撞上三个问题：

- **长任务做不完**：上下文一满，任务就断；工具一多，模型开始忘记边界。
- **过程不可信**：模型说“已经完成”，但文件没写、按钮没点、网页没刷新。
- **能力越接越碎**：每家模型一套 API，每个工具一套权限，每个自动化项目一套交互，最后变成互不相干的插件拼盘。

NexcoreWork 用一套本地运行时解决这些问题：上下文按预算治理，工具按风险和内容审批，动作有投递状态与重试语义，结果有验证证据，项目状态可以回看和恢复。

## 一个统一的产品

### 模型与路由

- 支持任意 OpenAI 兼容端点，也支持本机 Ollama。
- 模型按对话、看图、出图、语音识别等能力标签路由。
- 可配置降级链；一个端点不可用时换下一个，不会静默切换到付费模型。
- 每次调用前应用单次与单日预算护栏。
- 内置官方文档与价格快照查询，模型页提供常见供应商的免费额度与申请入口。
- 免费模型 Auto 会先判断任务类型，再按能力、上下文和本机实测延迟选择端点。

### 智能体与任务执行

- 主智能体采用“判断 → 计划 → 执行 → 验证”的最少步骤原则。
- 子智能体可隔离上下文或携带父对话快照，但默认只能读，不能绕过审批写入。
- 内置代码审核、研究、设计、文档、复现、验证和任务跑腿等角色。
- 支持串行工作流、条件、循环、审批、断点、单步试跑、版本快照与恢复。
- 每次运行记录输入、工具调用、用时、审批、文件变化和最终结果，可按当时的定义快照回放。

### 上下文、知识与记忆

- 固定前缀、注入层、会话历史、当前输入四区块独立计量。
- 上下文超限时按固定顺序处理：清理旧工具结果 → 结构化压缩 → 缩减注入层 → 拒绝执行；安全约束不会被压缩掉。
- 本地知识库使用 SQLite FTS5 中文检索，回答以 `[K1]` 形式引用真实来源。
- 可选接入本机 XERJ，检索代码、文档精确片段或已同步的 Corpus Hub。
- 记忆支持轮数与空闲触发、去重、敏感过滤、时效淘汰、图谱召回和项目级真源。
- 每个工作区可生成 `.NexcoreWork/`，把对话流水、提炼结论和项目事实跟目录一起保存。

### 工作区与文件

- 默认自动创建会话工作区，同一会话后续轮次固定复用。
- 支持文本、Markdown、PDF、Word、Excel、PPT、HTML 和常见数据文件。
- 文件读写受工作区边界约束；命令执行和系统工具走独立审批链。
- 长文件支持分段读取、分段写入和分块预览，避免一次输出过大导致整轮中断。
- 生成的图片、报告、代码和安装包都返回真实本地路径，不以“应该已完成”代替产物。

### 桌面、浏览器与手机

- 桌面端和浏览器端共用同一套本地服务、数据目录和内核。
- 手机可扫描电脑端生成的一次性连接码进入单栏远程工作台；业务流量使用 Noise_XXpsk0 端到端加密。
- Android 壳支持扫码配对、系统通知和直接连接局域网 WebSocket。
- 桌面、浏览器和手机看到的是同一份会话、审批、任务进度和产物。

## Computer Ctrl：统一控制内核

Computer Ctrl 不是把几个自动化库并列暴露给模型，而是一套统一的控制内核。

模型始终只看到一个入口：`builtin_computer`。观察、定位、动作、验证和回执都在内核内完成。

### 五段式执行链

```text
Observe   观察语义树、Windows 清单或浏览器页面
Resolve   把角色、名称、窗口或选择器解析成稳定目标
Act       选择语义动作、窗口动作或浏览器动作
Verify    读回值、状态、URL 或系统焦点
Receipt   记录路线、投递状态、可重试性和证据
```

### 能力路由

内核按“能看懂、能定位、能验证”的优先级选择路线：

| 路线 | 适用场景 | 默认行为 |
|---|---|---|
| 语义无障碍 | 常规桌面应用、菜单、输入框、列表 | 首选；使用稳定 ref，不盲点坐标 |
| Windows 原生 | 窗口清单、聚焦、移动、缩放、最小化、最大化、剪贴板 | 统一为桌面动作，不另开一套模型工具 |
| 浏览器 | 网页、表单、页面状态、URL 验证 | 使用紧凑快照和浏览器语义动作 |
| 坐标兜底 | Canvas、无可访问性树的异常界面 | 显式开启并审批；动作后禁止自动重试 |

内置观察视图：

```json
{ "view": "windows" }
{ "view": "displays" }
{ "view": "apps" }
{ "view": "notifications" }
{ "view": "surfaces", "app": "应用名" }
{ "view": "semantic", "app": "应用名" }
{ "surface": "browser", "view": "surfaces" }
```

统一桌面动作：

```text
open / click / double_click / right_click / focus / fill / type
press / select / check / uncheck / toggle / scroll / screenshot
window_focus / window_resize / window_move
window_minimize / window_maximize / window_restore
clipboard_get / clipboard_set / clipboard_clear
```

网页任务使用独立浏览器通道，不操控用户桌面上的 Edge 窗口：

```json
{ "surface": "browser", "action": "open", "url": "https://example.com" }
{ "surface": "browser", "action": "set_value", "target": { "selector": "#query" }, "text": "热点" }
{ "surface": "browser", "action": "key", "key": "Enter" }
{ "surface": "browser", "action": "verify", "target": { "selector": "#result" }, "property": "text", "value": "提交成功" }
```

`open_url`、`navigate`、`goto` 会自动路由到浏览器；成功打开一次后，同会话的 `set_value`、`key`、点击和读页会继续使用浏览器通道。常用应用名也会归一化，例如 `Microsoft Edge → msedge.exe`、`计算器 → calc.exe`。

验证桌面或网页文字时使用 `property: "text"` 和明确的 `value`；`property: "exists"` 只证明目标存在，不能冒充文本值校验。最小化窗口的聚焦会先还原再重试，Windows 前台锁阻止原生聚焦时会用标题栏点击作为最后兜底，并重新枚举窗口确认焦点。

### 统一回执

每次观察或动作都返回同一套结构：

```json
{
  "schema": "nexcore.control.receipt/v1",
  "operation": "act",
  "route": {
    "surface": "desktop",
    "engine": "windows",
    "strategy": "native-window"
  },
  "effect": {
    "delivery": "delivered",
    "retry": "unsafe"
  },
  "evidence": {
    "complete": true,
    "verified": false
  }
}
```

`delivery` 说明动作是否可能已经落地；`retry` 说明能否安全重试；`evidence` 说明有没有完成读回验证。模型必须先看回执再决定下一步，避免一次点击失败后重复点击。

### Windows 能力吸收

Windows 控制能力参考了 [CursorTouch/Windows-MCP](https://github.com/CursorTouch/Windows-MCP) 公开的桌面交互语义，包括桌面清单、窗口管理、剪贴板、等待条件和统一动作验证。

在 NexcoreWork 中，这些能力被吸收到同一个控制协议里：

- 不启动第二个 MCP 服务；
- 不把上游工具名直接暴露给模型；
- 不复制上游的 Python 服务实现或二进制依赖；
- 文件、注册表、PowerShell、进程终止等高危能力继续留在已有工具与审批边界中；
- 剪贴板正文不写入运行轨迹和持久化回执。

### 可复用程序

验证过的语义流程可以保存为程序，用参数重复执行：

```text
observe → act → verify → program_save → program_run
```

程序只允许语义 ref、窗口目标和稳定字段，不接受一次性快照 ref、坐标点击、任意脚本或 shell。

### 电脑规划模式与安全闸

面对“在记事本里输入这句话并保存”这类要在屏幕上完成的小任务，`builtin_computer` 的 `mode=plan` 让规划模型看着截图逐行写命令，每一行先过安全闸，再按顺序执行，然后重新看屏幕：

```text
看屏幕（无障碍树 + 截图） → 规划模型流式写命令行 → 逐行过闸 → 确认 / 执行 → 回读
```

- **行命令语法**：`click X Y`、`type "…"`、`press ctrl+s`、`press #N`（按元素编号）等。解析器容忍模型实际的写法（项目符号、代码围栏、智能引号），跳过 `<think>` 块；坐标越界、未闭合引号都会被拒绝并说明原因。
- **四级安全闸**：硬拒绝（向终端输入 `rm -rf`、`curl | sh`、`format c:` 等）→ 必确认组合键（Alt+F4、Ctrl+W、Shift+Delete、Ctrl+Enter 等）→ 风险打分（决策模型只回答“这一步是否不可撤销且高风险”，2.5 秒没答上来换离线启发式，回答格式错误按“要问”处理）→ 名称下限（目标叫 Send、Delete、提交、支付时，低分也要问）。普通具名文本框的单行输入走快速通道，不花模型调用。
- **输入保护**。规划解析出的输入正文按任务隔离，任务结束后清理。逐行事件和回执仅保留长度与类型。原始对话、外层工具请求和屏幕截图仍可能含有敏感信息。
- **即时命令**。在排练或驱动模式下，规划入口可直接解析“翻一页”“下一个标签页”等滚动与快捷键指令，无需识图模型。每一步仍通过安全闸，配置的决策模型也可能参与判定。
- **远程共享**。每次规划可能向远程模型发送屏幕信息时，截屏前会列出接收方和数据范围。授权只对本次规划有效。拒绝后本次规划停止。排练同样适用。
- **需要你**。顶部显示所有会话的待确认数量。点击可按会话检查普通工具审批、逐行操作和远程共享请求。每条请求单独处理。
- **控制模式**（设置页，默认「排练」）：排练只给判定、不执行；后台只通过无障碍树操作；驱动真实操作，需要确认的行逐行弹审批卡片（不过期；拒绝后规划会换一条路）；引导只指给用户看。模式只听用户的，模型在工具参数里写什么都没用。
- **六段计时**：观察、传输、推理、派发、应用响应、回读；过程面板逐行显示命令、判定与耗时。

#### 融合进度

| 参考项目 | 已接到产品入口 | 尚待实现或验收 |
| --- | --- | --- |
| [freefall](https://github.com/walidboulanouar/freefall)（MIT） | 规划循环、命令语法、逐行安全检查、部分即时命令、远程共享确认 | 按住说话、桌面覆盖层、双击 Esc 全停、人工接管、本机语音专用通道、真机验收 |
| [Alma](https://github.com/yetone/alma)（MIT） | 跨会话“需要你”入口，复用现有审批队列 | ACP 外部代理会话及提问、主导者与群集看板、兼容 API 和 MCP 服务端、消息渠道、定时任务、线程账本、可选远程中继 |

这些功能在项目现有的 Node/TypeScript 栈中实现。详细范围见 [开发文档第 23.4 节](docs/开发文档.md)。

## 验证方案

Computer Ctrl 的验收不是“看它有没有弹窗”，而是检查动作是否真正落地并可复核。

### 1. 协议层

- 所有观察和动作都必须生成 `nexcore.control.receipt/v1`。
- 回执必须区分 `delivered`、`delivered_unverified`、`not_delivered`。
- 可能已经落地的动作必须返回 `retry: unsafe`。
- 参数校验失败不能被记为动作失败，不能触发后续动作熔断。

### 2. 路由层

- 语义应用默认走无障碍 ref。
- 网页默认走浏览器语义路由。
- 窗口和剪贴板走 Windows 原生路由。
- 坐标只有在显式开启后可用。
- 未知视图、未知格式和越界窗口尺寸必须在执行前拒绝。

### 3. 真实系统冒烟

在 Windows 上至少验证：

1. `status` 能识别无障碍、浏览器和可选坐标能力；
2. `observe(view=displays)` 能返回真实分辨率与缩放；
3. `observe(view=windows)` 能返回当前窗口清单；
4. `window_focus`、`window_resize` 能作用于明确指定的窗口；
5. `clipboard_set` 使用 stdin，剪贴板正文不进入轨迹；
6. 按钮、输入框和窗口状态遵循“观察 → 动作 → 验证”；
7. 锁屏、权限拒绝和动作超时不会被伪装成成功。

仓库提供可重复执行的 Windows 真机闭环，使用临时 WinForms 窗口，不触碰用户已有文档：

```bash
npm run test:computer:live
```

电脑规划模式另有一条真机排练：内核真的截屏、读无障碍树，规划模型换成脚本，每一行照常过安全闸，排练模式下内核的动作入口一次都不会被调用。屏幕锁定时它会直接说明并退出（需要一扇能来到前台的窗口）。

```bash
npm run test:computer:plan
```

面向普通用户的自然语言黑盒提示词见 [用户黑盒测试提示词](./docs/用户黑盒测试提示词-2026-11-15.md)；技术回执与逐项验收细则见 [产品真机测试样例](./docs/产品真机测试样例-2026-11-15.md)。

### 4. 集成层

```bash
npm run typecheck
npm test
npm run build
npm run test:browser
npm run desktop:setup
```

历史验收基线（2026-11-15，早于本轮电脑规划改动）

- TypeScript 类型检查通过；
- 核心测试 `246/246`；
- 浏览器端到端验收 `87/87`；
- Electron 桌面壳与内置浏览器烟测通过；
- Windows Computer Ctrl 真机闭环通过，包含窗口还原/聚焦、语义输入、计算器点击、文本读回与关闭。

安装包还要跑启动、服务和安装冒烟测试；手机安装包需确认官网直链可下载、版本号与桌面端内置的二维码下载地址一致。

## 快速开始

### 安装包

安装 [NexCode Windows x64 安装包](https://github.com/yan-stone-computer/nexcorework-site/releases/tag/v3.0.0) 后，桌面和开始菜单会提供两个入口。

- `NexCode`：独立桌面窗口；
- `NexCode 浏览器版`：使用系统默认浏览器打开同一份本地工作台。

数据默认保存在 `%APPDATA%\nexcorework`，工作区默认根目录为 `D:\NexCode\Workspaces`。

### 从源码启动

要求 Node.js 22.13 或更高版本。公开源码不含共享模型凭据。首次运行时配置自己的模型 API 密钥，或连接本地 Ollama。

```bash
npm ci
npm run web
npm run desktop
```

常用检查：

```bash
npm run typecheck
npm test
npm run build
npm run test:browser
npm run bench
```

### 第一次使用

1. 选择或配置一个模型端点。
2. 默认情况下联网需要一次显式授权；只使用本机模型时可以保持本地模式。
3. 新建对话后会自动创建独立工作区。
4. 需要操作外部应用时，再打开 Computer Ctrl；智能体仍会在每次高风险批次前请求确认。
5. 电脑控制模式默认是「排练」：智能体会写出它打算执行的每一行命令和安全闸的判定，但不会真的操作。看过几次、确认它打算做的事没问题，再在设置里切到「驱动」。

## 手机端

电脑端开启局域网控制后生成 5 分钟一次性二维码。手机安装应用后从应用内扫码配对，不会把浏览器扫码误当成授权。

配对完成后，手机端只显示当前工作区相关会话、任务进度、审批和输入框，不允许修改供应商、密钥、系统设置或权限规则。每台手机使用独立设备令牌，可在电脑端随时撤销。

## 架构

```text
apps/desktop        Electron 壳、窗口生命周期、安装入口
apps/web            React 界面、对话、工作台、设置与移动端布局
packages/core       模型、运行时、工具、存储、技能、记忆、项目与 IPC
packages/context    上下文预算、结构化压缩、注入层与治理策略
packages/ctrlcomputer
                    统一电脑控制内核、语义路由、Windows 能力、程序运行时，
                    以及电脑规划的行命令语法、安全闸、决策模型与规划循环
packages/catalog    内置技能与智能体方法
scripts             构建、启动、发布、截图和烟测
tests               单元、集成、浏览器端到端与安装包验收
docs                技术报告、资源清单、架构审计与竞赛材料
```

一次任务的路径：

```text
界面
  → 本地服务
  → 运行时（钉工具定义 → 计量上下文 → 调模型）
  → 工具执行（审批 → 回执 → 验证）
  → 事件流
  → 对话、产物与项目记录
```

## 安全与隐私

- 本地服务只监听 `127.0.0.1`，但这不是操作系统级沙箱。
- 文件操作受工作区边界约束；完全权限模式会明确扩大边界。
- 命令执行以当前用户身份运行，必须逐条审批，不提供“永久记住”。
- 默认不出网；远程模型、搜索和联网抓取需要显式授权。
- API Key 保存在本机数据目录的 `.env`，界面不回显，导出不包含。
- 电脑控制坚持语义优先、最小动作、先观察后执行、动作后验证。
- 剪贴板读取和写入的正文不进入持久化回执与运行轨迹。
- 卸载应用不会自动删除数据目录。

## 开源与许可

本仓库代码以 [MIT](./LICENSE) 许可开放。

主要模块与参考：

- [NexcoreMemory](https://github.com/yan-stone-computer/Nexcode/tree/main/projects/NexcoreMemory)：FTS5 候选、图谱扩展、混合评分、MMR、遗忘和项目记忆真源。
- [NexcoreToolGuard](https://github.com/yan-stone-computer/Nexcode/tree/main/projects/NexcoreToolGuard)：工具风险分级、内容绑定审批、调用上限、脱敏和失败熔断。
- [NexcoreAgent](https://github.com/yan-stone-computer/Nexcode/tree/main/projects/NexcoreAgent)：组合文件、记忆、上下文、视觉、审批与运行轨迹的薄编排框架。
- [NexcoreVision](https://github.com/yan-stone-computer/Nexcode/tree/main/projects/NexcoreVision)：视觉证据链。
- [NexcoreFileRead](https://github.com/yan-stone-computer/Nexcode/tree/main/projects/NexcoreFileRead)：PDF、Office、图片、HTML 与数据文件的本地读取链路。
- [agent-desktop](https://github.com/vercel-labs/agent-desktop)：语义桌面观察与动作运行时。
- [agent-browser](https://github.com/vercel-labs/agent-browser)：浏览器语义自动化运行时。
- [Windows-MCP](https://github.com/CursorTouch/Windows-MCP)：Windows 桌面能力与交互语义参考，MIT License。
- [freefall](https://github.com/walidboulanouar/freefall)：电脑规划的行命令语法、安全闸与决策契约的设计参考，MIT License。
- [alma](https://github.com/yetone/alma)：外部智能体接入（ACP）与群集编排的设计参考，MIT License。

第三方组件、版本、许可证与使用边界见 [NOTICE](./NOTICE) 和
[开源及第三方资源使用清单](./docs/竞赛/02-开源及第三方资源使用清单.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [开发文档](./docs/开发文档.md) | 需求、模块、接口、权限与运行时设计 |
| [开源及第三方资源使用清单](./docs/竞赛/02-开源及第三方资源使用清单.md) | 组件、许可证与自主开发边界 |

## AI 工具使用说明

本项目使用生成式人工智能与智能体工具辅助编码、测试和文档撰写。所有进入仓库的实现都经过阅读、运行和修改；类型检查、集成测试、浏览器验收、构建和安装包烟测是每轮改动的最低门槛。
