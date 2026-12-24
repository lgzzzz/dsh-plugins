# dsh-directory-picker-browse：应用内目录浏览选择器

> **概述**：这个插件把「添加工作区…」和 Edit workspace 的 **Add folder** 的目录选择固定成应用内浏览对话框，而不是宿主系统自带的文件夹选择框。它停用上游自适应选择器，直接组合浏览后端，并由浏览器半部占用四个目录流位置，把每一处入口交给常驻的 `directory.browser.web` 工厂渲染。选择成功后交给工作区的路径与上游语义一致。

-----

## 作用范围与边界

| 位置 | 做法 |
|---|---|
| `directory-picker` 行 | `disabled: true`：停用自适应选择器（宿主半部与浏览器半部都不挂载） |
| 浏览后端 | 插入 `@deepseek-ai/dsh-host-directory-picker-browse` 行，提供 `ctx.directoryPicker` 的浏览能力（列目录、新建子目录） |
| 浏览器半部 | 插入本包行；`src/client.ts` 等 ui-workspace 声明四个目录流位置后，各注册一个占位组件，渲染 `directory.browser.web` 工厂并把 owner 的 `open` / `busy` / 结果回调原样转交 |
| 目录流位置 | `conversation.hero.workspace.directoryFlow`（空白页）、`sidebar.workspaces.directoryFlow`（左栏浏览区）、`workspace.picker.directoryFlow`（每个 `workspace.picker` 实例）、`workspace.dialogs.directoryFlow`（Edit workspace 对话框的 **Add folder**） |

DSH 0.4.0-alpha.1 起，ui-workspace 的 Edit workspace 对话框声明第四个目录流位置 `workspace.dialogs.directoryFlow`，由对话框的 **Add folder** 打开。本包占用它之后，从 Edit workspace 也可以给已有工作区添加文件夹；如果只占用旧的三个位置，Edit workspace 对话框里不会出现 **Add folder**。

**边界**：不插 `@deepseek-ai/dsh-client-ui-directory-picker-browse` 的 client 行——web-app 已自带常驻的 `ui-directory-picker-browse` / `ui-directory-picker-native` 两行，重复注册同一条工厂会撞车。`directory.browser.native` 工厂仍被注册，但没有位置占用它，系统对话框不会出现。本插件不改变「选中目录 → 新建工作区」的语义，也不接管目录列表的读取与新建。

上游 `directory-picker` 行只做自适应：它按宿主事实（绑定地址、是否信任远程权威、是否经 SSH 启动、显示会话、Linux chooser）选后端，没有配置项，也不接受由组合行钉住交互方式。因此固定浏览模式只能停用整行并自行组合后端与占位。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.ts` | 宿主半部：空实现；浏览后端由 patch 插入的行挂载 |
| `src/client.ts` | 浏览器入口：四个目录流位置的等待与占位注册、`directory.browser.web` 转发 |
| `cordis.patch.yml` | 停用自适应行，插入浏览后端行与本包行 |
| `contract.json` | 四个位置、浏览工厂名与浏览后端服务名的构建后契约 |

## 上游契约与校验

清单在 [`contract.json`](../dsh-directory-picker-browse/contract.json)（6 条）：四个目录流位置名、`directory.browser.web` 工厂名、浏览后端的 `directoryPicker` 服务名。任何一条改名或消失，`check:css` 失败并说明对应入口的失效方式。

| 上游契约变化 | 可见后果 |
|---|---|
| 某个目录流位置改名 | 该处入口按位置未占用处理而隐藏（不是死按钮）：「添加工作区…」消失，或 Edit workspace 不显示 **Add folder** |
| `directory.browser.web` 工厂改名 | 四个位置都渲染 null，目录选择入口全部隐藏 |
| 浏览后端不再提供 `directoryPicker` | 对话框打不开目录列表，「添加工作区…」报错 |

## 验证

- 单元：`node test/run-all.mjs`。加载 `lib/client.js` 产物，断言它只注入 `slots`、不向模块表要外部模块，并在四个位置各注册一个占位；占位把 owner 会话与回调原样转给 `directory.browser.web`，工厂缺席时渲染 null。
- 契约：`node ../scripts/check-css.mjs`。
- 手工：从空白页、左栏与 `workspace.picker` 三处「添加工作区…」打开的都应是应用内对话框；在 Edit workspace 对话框点 **Add folder** 也应打开应用内对话框；选中目录后新工作区出现，或在已有工作区中加入该文件夹。

## 进一步探索

- [插件挂载、卸载与生效](plugin-mounting.md)
- [DSH 插件五种「名字」](plugin-naming.md) —— patch id / name 与包名、导出名的分工。
- [DSH 插件需求族与作用边界](plugin-scope.md)
