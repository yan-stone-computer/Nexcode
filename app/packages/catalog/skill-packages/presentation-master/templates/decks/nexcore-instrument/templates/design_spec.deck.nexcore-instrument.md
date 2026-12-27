---
deck_id: nexcore-instrument
kind: deck
category: brand
summary: NexcoreWork 产品发布、技术汇报、方案评审与比赛答辩使用的仪器台式演示系统
keywords: [NexcoreWork, 精密仪器, 产品发布, 技术汇报, 演示系统]
primary_color: "#3FBBE0"
canvas_format: ppt169
canvas_width: 1280
canvas_height: 720
canvas_viewbox: "0 0 1280 720"
replication_mode: standard
native_structure_mode: structured
page_count: 6
placeholders:
  01_cover: ["{{TITLE}}", "{{SUBTITLE}}", "{{AUTHOR}}", "{{DATE}}", "{{COPYRIGHT}}"]
  02_toc: ["{{PAGE_TITLE}}", "{{TOC_ITEM_N_TITLE}}", "{{TOC_ITEM_N_DESC}}", "{{CONTENT_AREA}}", "{{PAGE_NUM}}"]
  03_chapter: ["{{CHAPTER_NUM}}", "{{CHAPTER_TITLE}}", "{{CHAPTER_DESC}}", "{{PAGE_NUM}}"]
  04_content: ["{{PAGE_TITLE}}", "{{CONTENT_AREA}}", "{{SOURCE}}", "{{PAGE_NUM}}"]
  05_metrics: ["{{PAGE_TITLE}}", "{{KEY_MESSAGE}}", "{{METRIC_1_VALUE}}", "{{METRIC_1_LABEL}}", "{{METRIC_2_VALUE}}", "{{METRIC_2_LABEL}}", "{{METRIC_3_VALUE}}", "{{METRIC_3_LABEL}}", "{{SOURCE}}", "{{PAGE_NUM}}"]
  06_ending: ["{{TITLE}}", "{{SUBTITLE}}", "{{CONTACT_INFO}}", "{{COPYRIGHT}}"]
---

# NexcoreWork 仪器台演示系统 — Design Specification

## I. Template Overview

| Application context | Definition |
|---|---|
| Recurring presentation family | 产品发布、技术汇报、方案评审、比赛答辩、版本路线与内部复盘 |
| Intended audiences and outcomes | 面向用户、评委、技术团队和合作伙伴；帮助受众快速看懂问题、产品逻辑、真实证据与下一步 |
| Delivery and reading assumptions | 以现场讲述为主，同时允许会后独立阅读；高密度证据页必须保留来源和口径 |
| Representative narrative/page roles | 封面、目录、章节、双栏内容和指标证据；具体选页、顺序与重复由当前项目决定 |

- 视觉身份是“精密仪器工作台”：深色底板、青蓝信号色、细网格、轨道环、状态点和等宽微标签。
- 页面不是网页卡片集合；结构由阅读关系决定，容器只在确实需要边界时出现。
- 浅色内容页提供长阅读和证据展示，深色封面与章节页提供节奏和品牌记忆。

## II. Color Scheme

| Role | Color | Application |
|---|---|---|
| Signal cyan | `#3FBBE0` | 关键状态、焦点、数据高亮和结构线 |
| Instrument dark | `#0C0D10` | Master 背景、封面与章节页 |
| Raised graphite | `#181B22` | 深色页上的次级面板 |
| Paper | `#F7F8FA` | 内容页背景 |
| Pure white | `#FFFFFF` | 浅色内容面板与主要文字 |
| Primary ink | `#191C21` | 浅色页标题与正文 |
| Secondary ink | `#596270` | 注释、来源与次级说明 |
| Line dark | `#282E38` | 深色页边界和网格 |
| Line light | `#E8EBEF` | 浅色页分隔线 |
| Success | `#72D297` | 已验证、完成和正向状态 |
| Warning | `#E8C979` | 待确认、风险与限制 |

## III. Typography

| Role | Font stack | Application |
|---|---|---|
| Chinese display and body | `"HarmonyOS Sans SC", "MiSans", "Microsoft YaHei", sans-serif` | 标题、正文、标签和结论 |
| Technical metadata | `"JetBrains Mono", "Cascadia Mono", Consolas, monospace` | 页眉、编号、指标、来源和状态 |

正文基线约 18–22 px；微标签使用 11–13 px 大写拉丁与数字。所有导出字体以目标 PowerPoint 已安装字体为准。

## IV. Signature Design Elements

- Master 使用深色 `#0C0D10` 全幅底；浅色 Layout 用 `#F7F8FA` 全幅底覆盖，形成明确的深浅节奏。
- 左上角统一使用 `NEXCORE / <PAGE ROLE>` 等宽微标签，右侧配状态点；不放大 Logo。
- 章节与封面使用细轨道环和单点卫星，不依赖渐变或位移动画。
- 内容页左侧保留 72 px 深色仪器轨，标题自 120 px 开始；标题是页面主张而不是固定“内容页”标题。
- 指标页使用三个等宽指标槽，数字与标签分开；结论条先于数字出现。
- 所有正文槽从左上开始，常规内容左对齐；只有封面和章节标题允许短文本居中。

## V. Page Roster

| File | Master | Layout key | PowerPoint picker name | Visual character | Reusable slots |
|---|---|---|---|---|---|
| `01_cover.svg` | `nexcore_instrument` | `cover` | Cover | 深色仪器台、右侧轨道环、左上微标签 | 标题、副标题、作者、日期、版权 |
| `02_toc.svg` | `nexcore_instrument` | `agenda` | Agenda | 浅色纸面、双栏目录、右侧状态环 | 页面标题、目录项标题与说明、页码 |
| `03_chapter.svg` | `nexcore_instrument` | `section` | Section Header | 深色章节页、超大章节号、青蓝竖标 | 章节号、章节标题、章节说明、页码 |
| `04_content.svg` | `nexcore_instrument` | `content` | Title and Evidence | 浅色双栏内容、左深色轨、开放证据区 | 页面标题、内容区、来源、页码 |
| `05_metrics.svg` | `nexcore_instrument` | `metrics` | Metric Evidence | 浅色指标页、结论条、三个指标槽 | 页面标题、核心结论、三组指标值/标签、页码 |
| `06_ending.svg` | `nexcore_instrument` | `closing` | Closing | 深色结束页、轨道环、联系与版权 | 标题、副标题、联系信息、版权 |

## VI. Assets

无外部位图资产。轨道、状态点、分隔线和网格全部使用可编辑原生 SVG 几何。
