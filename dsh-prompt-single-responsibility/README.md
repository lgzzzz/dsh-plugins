# dsh-prompt-single-responsibility

编写或修改代码时，让模型遵守单一职责原则：每个模块 / 文件 / 类 / 函数 / 组件只承担一件事，只为一个原因被修改。

插件只有宿主半部：启动时向 DSH 的系统提示词注册一个固定区段，之后每个会话、每一次提示词装配都会带上这段要求。它不新增工具、不改文件、不读项目内容，也不检查产物。

## 它要求什么

- 一个单元只做一件事、只为一个原因修改；按修改理由拆，不按行数拆，也不为拆而拆；
- 函数名要说清一件事，需要「并且 / 与 / 然后」连接两个动作就拆；新增职责先新增单元，不往原单元加分支或开关，同一变化点只落在一个单元里；
- 编排只决定顺序与组合，不重复实现被调用单元的规则，不越界决定文案、权限与持久化；被调用单元不反向依赖编排层；
- 模块只导出与职责一致的少量 API，依赖用参数或注入传入，不共享可变内部状态；前端组件同样适用，超过一屏即拆；
- 改旧代码只拆与本次改动相关的部分，不顺手重构无关代码；
- 交付前用「一句不带并且的话能否说清职责」自检。

正文完整内容在 [`index.ts` 的 `SRP_PROMPT`](index.ts)。

## 配置

在 profile 的 `cordis.patch.yml` 里改这一行（设置 → 插件里也可关闭整个插件）：

```yaml
- id: dsh-prompt-single-responsibility
  name: dsh-prompt-single-responsibility
  config:
    enabled: true        # false = 保留安装但不注入
    order: 650           # 区段位置：团队策略(600) 之后、工具指引(800 起) 之前
    extraRules: ''       # 追加到标准之后的项目补充要求
```

`extraRules` 按字面进入提示词，不解析 `{{变量}}`——未解析的变量会让整次提示词装配失败，这里从源头避免。补充要求会带一行来源说明，追加在标准之后。

改配置后下一次提示词装配即用新文本；`enabled`、`order` 与 `extraRules` 的取值在插件激活时读取，改完保存即触发重组合。

## 生效与验证

- 注入的是系统提示词区段 `prompt-single-responsibility:policy`，位于 `TEAM_POLICY`（600）之后；
- 关闭插件后区段随之撤下，已发生的会话不追溯改写；
- 提示词是「要求」而不是强制：模型仍可能不遵守，也没有 lint 兜底。需要硬约束时另配静态检查（lint、依赖方向测试、架构测试）；
- 每个会话首次装配会多一段固定文本，之后按增量更新。

## 边界

- 不读取工作区、不扫描代码、不判断某次改动是否真的「单一职责」；
- 不改写模型请求、不阻塞工具、不检查提交；
- 与其它提示词插件共存：区段名不同，各自独立；同名的另一条注册会按最近一条覆盖。

## 开发

```bash
cd dsh-prompt-single-responsibility
pnpm typecheck      # tsc --noEmit
pnpm test           # node test/run-all.mjs
```

仓库内的实现与运维说明见 [`docs/dsh-prompt-single-responsibility.md`](../docs/dsh-prompt-single-responsibility.md)。
