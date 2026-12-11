# dsh-prompt-single-responsibility

向系统提示词注入一条固定要求：编写或修改代码时遵守单一职责原则。插件只有宿主半部，`index.ts` 由 Node Type Stripping 直接加载，没有构建产物；装上后不需要改各项目的 `AGENTS.md`，也不再依赖每个项目各自维护这条规则。

## 目录

- [装与用](#装与用)
- [注入通路](#注入通路)
- [正文与配置](#正文与配置)
- [验证](#验证)
- [边界](#边界)

<details>
<summary>Dev Note</summary>

`apply()` 只做一件事：`ctx.inject(['systemPrompt'])`，在服务就绪后注册区段 `prompt-single-responsibility:policy`。区段 `text` 是函数，每次装配重新合成 `SRP_PROMPT` 与配置里的 `extraRules`；`interpolate: false` 让 `{{...}}` 按字面进入提示词（未解析变量会让装配失败）。`enabled: false` 时直接返回，不注册区段，所以关闭后不会向模型发送空更新。排序取 650：在 `TEAM_POLICY`（600）之后、按工具划分的指引（`PTC_ONLY` 800 起）之前。两条测试锁住这些约定：`test/section.test.mjs` 用假 ctx 检查注册形状、正文要点、补充要求与关闭行为；`test/plugin-shape.test.mjs` 检查包名、导出与补丁。

</details>

-----

## 装与用

和仓库其它插件一样，经 `plugin_manager` 的 `install_bundle`（target 为插件目录绝对路径）或 `dsh plugin --profile web add` 挂载。`./add-plugins.sh` 整仓挂载时也会带上本插件。

挂上即生效：web profile 的 HMR 在插件文件变化时重组合，不需要重启 `dsh web`；profile 未启用 HMR 时重启进程。

生效后模型侧的表现：所有会话的系统提示词里多一段「编写或修改代码时，遵守单一职责原则（SRP）」的要求。它在写代码前就进入上下文，不需要模型主动加载技能，也不依赖用户用 `/` 命令触发。

## 注入通路

一条注册：

```ts
ctx.inject(['systemPrompt'], promptCtx => {
  promptCtx.systemPrompt.section({
    name: 'prompt-single-responsibility:policy',
    order: 650,
    text: () => composePrompt(extraRules),
    interpolate: false,
  })
})
```

- 注册随插件 fiber 卸载自动注销，不需要手写清理；
- 区段按名字标识：同作用域里另一条同名注册会按「最近一条」胜出，卸载后撤下；
- 区段文本只在装配时求值一次，之后按增量更新；只改文本不会让历史消息重排；
- 提示词服务缺席时（精简 profile 未挂 `dsh-system-prompt`），`ctx.inject` 让本插件静默不激活，而不是抛错。

## 正文与配置

正文在 `index.ts` 的 `SRP_PROMPT`，覆盖「拆什么、按什么拆、什么时候不拆、改旧代码的范围、交付前自检」五类判断，避免只重复原则而给出不可执行的指令。改正文要改代码，重组合后生效。

配置三项，写在 profile 的 `cordis.patch.yml` 这一行里：

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `enabled` | `true` | `false` 时保留安装但不注入，连 `systemPrompt` 都不取 |
| `order` | `650` | 区段排序位置；同一位置的区段按名字的代码单元序排列 |
| `extraRules` | `''` | 追加到标准之后的项目补充要求；按字面注入，不解析 `{{变量}}` |

`extraRules` 会带一行「额外要求（来自 dsh-prompt-single-responsibility 配置）：」，所以补充要求和标准一眼可分。空白补充要求不产生空段落。

## 验证

```bash
cd dsh-prompt-single-responsibility
node test/run-all.mjs   # 或 pnpm test
node --check index.ts
pnpm typecheck
```

装好后还可以在「设置 → 插件」里确认本插件行已启用；提示词是否真的进入上下文，以新会话的首轮模型行为与提示词区段为准，而不是以插件出现在列表里为准。仓库根还可以跑：

```bash
node scripts/check-plugin-shape.mjs
```

它检查本插件的包名、描述长度、`engines.dsh`、补丁 id 唯一性、导出 name、图标、locale 与 `docs/README.md` 插件表是否一致。

## 边界

- 只注入要求，不检查产物：模型仍可能写出职责过多的代码，也没有 lint 兜底；
- 不读取工作区、不扫描代码、不判断某次改动是否真的单一职责；
- 不改写模型请求、不阻塞工具、不介入提交与审批；
- 与其它提示词插件共存：区段名各自独立，同名注册按最近一条覆盖；
- 若项目已有自己的 `AGENTS.md` 纪律，两者会同时进入上下文：插件负责默认基线，项目文件负责项目特有约束，冲突时以更具体、更近的项目文件为准。
