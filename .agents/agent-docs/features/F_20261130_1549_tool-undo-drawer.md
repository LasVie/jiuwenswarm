---
id: F_20261130_1549_tool-undo-drawer
title: 工具撤销清单的摘要与命令详情
type: F
author: Song Haoran
author_email: LasVie@users.noreply.github.com
modules: ["jiuwenswarm/channels/web"]
files: ["jiuwenswarm/channels/web/frontend/src/features/toolUndo/OperationRow.tsx", "jiuwenswarm/channels/web/frontend/src/features/toolUndo/ToolUndoPanel.tsx", "jiuwenswarm/channels/web/frontend/src/features/toolUndo/ToolUndoDrawer.tsx", "jiuwenswarm/channels/web/frontend/src/features/toolUndo/ToolUndoPanel.css", "jiuwenswarm/channels/web/frontend/tests/toolUndoOperationRow.test.mjs", "jiuwenswarm/channels/web/frontend/tests/toolUndoDrawer.test.mjs"]
designs: ["D-20261129-1937-tool-undo"]
---

# 工具撤销清单的摘要与命令详情

**操作记录**对应一次工具调用。**撤销记录**描述一次已执行的撤销，关联原操作编号。能否勾选由 core 返回的 `undoable` 决定，遵循 agent-core 设计 D-08 和 S_20 不变量 9。

以操作 #3 新建 `work/logs.log` 为例，清单收起时显示「#3 新建 work/logs.log」。点击摘要可展开已记录的工具参数、改动路径和可执行的撤销方式。复选框独立于展开控件。摘要取自已有记录，同一会话里的历史操作也适用。详情显示 core 保存的参数摘要，长命令受该字段的长度限制。

用户撤销 #3 后，清单保留「#6 撤销 #3」及后端给出的不可撤销原因。该行仍可展开查看改动的 `work/logs.log`，复选框禁用。界面仅为可选的记录展示撤销方式。

## 清单位置

点击聊天栏顶部的撤销按钮，清单在按钮下方 8 像素处展开，空间足够时两者右边缘对齐。打开右侧任务栏或拖动分隔线时，清单跟随按钮移动。聊天栏较窄时，清单缩窄并在栏内两侧留出 8 像素。清单过长时可在面板内滚动。

## 验证

`npm run test:tool-undo` 通过三个界面用例，分别覆盖展开命令与勾选的独立性、终态记录的文件详情与禁选、拖动分隔线后的面板定位与尺寸。生产构建通过。独立测试实例重启后，从页面地址取得的入口脚本与本地构建一致，经同一地址的 WebSocket 调用 `undo.rounds` 成功。该探测仅读取清单。
