# Nexcore 演示编排执行手册

本文件是 NexcoreWork 内“演示编排”技能的执行入口。底层保留了经 MIT 授权的 PPT 工作流实现；产品层名称、叙事规范、视觉语言和验收流程由 NexcoreWork 重新设计。

## 路由

先把请求归入一个生命周期：

| 请求 | 路由 |
|---|---|
| 从主题、资料、截图或旧 PPT 新建/重做演示 | 生成演示 |
| 保留现有 PPT 的页面、文字和顺序，只换视觉 | 重绘演示 |
| 保留 PPT 原生结构，仅改内容、顺序、备注或动效 | 编辑原生演示 |
| 建立可复用品牌/风格/版式/业务模板 | 建立演示模板 |

不要给用户列实现路线，内部判定即可。

## 生成演示

完整执行规则在以下资源里，按顺序按需读取：

- `workflows/routing.md`：路由与产物契约
- `workflows/generate-pptx.md`：标准生成
- `workflows/profiles/quick-generate.md`：明确要求“快速/直接出 SVG 再导出”时
- `workflows/profiles/image-to-pptx.md`：用户给的是逐页图片并要求还原成可编辑页
- `workflows/profiles/beautify-pptx.md`：保留内容与页数，重做视觉
- `workflows/edit-native-pptx.md`：保留现有 PPT 原生设计，只改内容或动效

生成前必须先读 `references/plan-core.md`、`references/strategist.md` 中当前路由要求的部分。用户材料不充分时，用 `builtin_web_search` / `builtin_web_fetch` 补齐关键事实；无法证实的内容标为待确认。

## 默认视觉模板

默认使用：

`templates/decks/nexcore-instrument/`

它是项目级精确模板根，包含：

- `templates/design_spec.deck.nexcore-instrument.md`
- 可复用 SVG 页面原型
- `exports/nexcore-instrument_template_preview.pptx`（若生成）

应用模板时读取 `references/shared-standards-core.md`、`references/pptx-structure-interface.md`，把模板复制到当前项目再生成，不修改内置模板本身。

## 工具调用

`builtin_skill_read` 返回的 `root` 是技能根目录。运行脚本时使用绝对路径，例如：

```text
python "<root>/scripts/svg_quality_checker.py" "<workspace>/templates" --template-mode --canonical-authoring
python "<root>/scripts/svg_to_pptx/svg_to_pptx.py" ... 
```

具体参数以对应 `scripts/docs/` 文档为准。命令必须在当前权限模式下经审批执行。

## 事实与叙事

每份演示先形成两张内部表：

1. **事实卡**：来源明确的数字、日期、能力和引用；用户决定；推断；缺口。
2. **页面任务卡**：每页只写“读者看完应相信什么”和“用什么证据支撑”。

标题写成结论。先讲问题和变化，再讲方案与证据；结尾给下一步，不写“谢谢观看”就结束。

## 质检

必须完成：

1. XML/结构检查；
2. 页面溢出、重叠、占位符、字体和引用检查；
3. 封面、最密页、图表页、结束页渲染为 PNG；
4. 每张 PNG 调用 `builtin_inspect_image`，问具体问题：裁切、对齐、层级、可读性、主体完整性；
5. 修复后重新渲染；
6. 实际导出 PPTX，确认页数、文件存在、可读取；
7. 最终回答给出可点击文件路径与仍未解决的风险。

## 品牌边界

面向用户时只显示 NexcoreWork 名称。第三方 MIT 归属见 `THIRD_PARTY_NOTICES.md`，不得删除或篡改。
