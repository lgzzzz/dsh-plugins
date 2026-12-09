# dsh-models-page-hide-deepseek-api

「设置 → 模型」页里不再出现 **DeepSeek API** 提供方那张卡片：卡片连同它的凭据状态与编辑入口一起消失，不留空行。DeepSeek 账号与其它提供方照常显示。纯客户端插件：在卡片内部渲染一个不可见标记元素，再用一条 CSS 规则按标记隐藏整张卡片；上游产物一行未改，从 profile 移除即恢复。

-----

## 它做的是什么

| | 行为 |
|---|---|
| 位置 | 提供方卡片内部的子槽 `settings.models.provider-card`，注册键 `llm-deepseek`（DeepSeek API 行的适配器命名空间） |
| 出现时机 | 每张提供方卡片都会派发这个子槽；条目只在 `provider.provider === 'deepseek-official'` 时渲染标记，其它提供方渲染为空 |
| 渲染内容 | 没有可见内容：一个 `hidden` 的零尺寸标记元素，不占行、不进无障碍树 |
| 效果 | 样式表用 `li:has(> [data-slot="settings.models.provider-card"][data-plugin="dsh-models-page-hide-deepseek-api"] > [标记])` 隐藏带标记的那张卡片；同页的 DeepSeek 账号、opencode-go、command code 等提供方不受影响 |
| 不改路由 | DeepSeek API 的 provider 仍注册着：已保存的模型选择继续可路由，网页搜索的 API Key 计费仍按原来的规则取密钥 |

-----

## 为什么是这个方案

| 方案 | 结论 |
|---|---|
| 在 profile patch 里禁用 `llm-deepseek` 行 | 会把 DeepSeek API 从整个进程摘掉：模型目录、ACP、子智能体模型列表都不再有它，网页搜索的 API Key 计费连接也一起消失。用户要的是**这个页面**不显示它 |
| 包住客户端 `llm/listProviders` / `llm/listConfigurableProviders` 再过滤 | 数据层确实能删掉这一行，但包的是 Cordis 远程命名空间服务的访问器，依赖运行时内部形状；本插件只需要一张卡片不显示 |
| 直接删 React 管理的那个 `<li>` | 会被下一次重渲染覆盖，还可能让上游的列表 diff 找不到节点 |
| 同一位置渲染一行说明或占位 | 用户要的是**不显示**，不是解释为什么没有 |
| **不可见标记元素 + 一条 `:has()` 规则（本实现）** | 用上游本来就给插件留的子槽拿到「这正是 DeepSeek API 卡片」的判定与挂载点；不碰数据、不删 DOM，卸载即恢复 |

-----

## 实现文件

| 文件 | 职责 |
|---|---|
| [`src/client.ts`](../dsh-models-page-hide-deepseek-api/src/client.ts) | 浏览器入口：挂样式、等提供方卡片子槽、注册标记组件 |
| [`src/registration.ts`](../dsh-models-page-hide-deepseek-api/src/registration.ts) | 槽键 / 注册键 / route id / 标记属性 / 注册选项（纯模块，测试直接 import） |
| [`src/guard.tsx`](../dsh-models-page-hide-deepseek-api/src/guard.tsx) | 标记组件：只对 `deepseek-official` 渲染不可见标记元素 |
| [`src/styles.ts`](../dsh-models-page-hide-deepseek-api/src/styles.ts) | 唯一一条规则：隐藏带标记的卡片所在行；幂等挂载 |
| [`index.ts`](../dsh-models-page-hide-deepseek-api/index.ts) | 宿主半部空实现 |
| [`contract.json`](../dsh-models-page-hide-deepseek-api/contract.json) + [`scripts/check-css.mjs`](../scripts/check-css.mjs) | 子槽 / 派发键 / 卡片 `<li>` 形态 / 槽包装锚点 / DeepSeek API route 的静态契约（8 条） |

`dsh.client.platform = web`、`immediately: true`：页面加载即挂。

-----

## 契约与静默失败

`pnpm --filter dsh-models-page-hide-deepseek-api check:css` 在上游改名时显式失败，而不是让隐藏规则在页面上静默失效：

| 失效的上游事实 | 页面上的表现 |
|---|---|
| 子槽 `settings.models.provider-card` 不再声明 | 标记无处挂载，DeepSeek API 卡片照常显示 |
| 子槽不再按 `row.adapterNs` 派发 | 注册键 `llm-deepseek` 对不上任何卡片，标记不渲染 |
| 渲染器不再把槽输出包在 `data-slot` / `data-plugin` 的包装 div 里 | 选择器中的 `> [data-slot=…][data-plugin=…]` 对不上，隐藏不生效 |
| 卡片不再是 `<li>`（`rowCard` / `setupCard` 形态） | `li:has(> …)` 找不到落点，隐藏整条失效 |
| DeepSeek API 的 route id 不再是 `deepseek-official` | 标记组件判定不通过，什么也不渲染 |
| DeepSeek API 的显示名不再是 `DeepSeek API` | 契约失败，提示确认隐藏的是否仍是同一张卡片 |

-----

## 验证

```bash
pnpm --filter dsh-models-page-hide-deepseek-api build
pnpm --filter dsh-models-page-hide-deepseek-api typecheck
pnpm --filter dsh-models-page-hide-deepseek-api test        # 注册契约 / 样式 / 产物装配 / 真 React 渲染
pnpm --filter dsh-models-page-hide-deepseek-api check:css   # 上游契约（8 条）
pnpm --filter dsh-models-page-hide-deepseek-api check       # 产物语法
```

产物测试把 `lib/client.js` 当成浏览器里的独立 bundle 加载，断言插件声明、样式注入、子槽注册，以及标记组件对 DeepSeek API / DeepSeek 账号 / 第三方提供方的不同输出；真 React 渲染断言 DeepSeek API 只输出那个不可见的标记元素、其它提供方输出为空。**视觉确认**需要挂进 profile 后打开「设置 → 模型」：DeepSeek API 那行不应再出现，DeepSeek 账号行照常。

-----

## 已知边界

- **只改这一个页面**：模型选择器、模型目录、ACP 与子智能体模型列表都不受影响——本插件只改「设置 → 模型」页的显示。
- **这个页面不再提供 API Key 的编辑入口**：卡片被隐藏后，不能从「设置 → 模型」配置或清除 DeepSeek API 的 API Key。需要配置时，可先卸下本插件，或改用 `DEEPSEEK_API_KEY` 环境变量（启动环境、`$cwd/.env`、`$DSH_HOME/.env`）。
- **注册键写死为 `llm-deepseek`**：那是 base patch 里 DeepSeek API 行的行 id，也是它设置命名空间的来源。如果 profile patch 把这一行改名（换 `id`），适配器命名空间随之改变，标记就挂不上——契约里没有可静态校验的 .yml，这种情况需要同步改 `src/registration.ts`。
- **行仍在数据与 DOM 里**：样式只是 `display: none`，页面快照仍包含这一个提供方，页面的「有没有可用提供方」「首次配置卡片」等判定照旧按原数据计算（未配置 API Key 的 DeepSeek API 本来也不算可用），只是它自己不再显示。
