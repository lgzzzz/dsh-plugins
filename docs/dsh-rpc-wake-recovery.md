# dsh-rpc-wake-recovery

休眠唤醒后卡住的 unary RPC 自动超时重发，避免「新建会话」点了没反应。

## 这个插件修的是哪条链

现象：网页一直开着，电脑睡一觉醒来后，DSH 页面上「新建会话」（侧栏工作区行的 +、全局新建、快捷键）都没反应——不提示、不转圈、也不建出会话；关掉网页重新打开就恢复正常。

根因在浏览器侧，不在宿主，也不是某个排序类插件：

1. **unary RPC 没有超时。** DSH 浏览器侧的普通 RPC 调用是 `dsh-client-connection` 里的
   `globalThis.fetch`，全链路没有任何超时（`src/client/rpc.ts`）。流式通道（WebSocket）
   有自己的断线重连，而这类「一问一答」的 POST 没有。
2. **睡醒后连接池里的连接可能半死。** macOS 休眠会让浏览器与 `127.0.0.1` 之间的 keep-alive
   连接进入半开状态。GET 这类幂等请求浏览器会自己重发，POST 不会，于是这次 `fetch` 既不
   resolve 也不 reject。
3. **一个永不 settle 的请求会被永久钉住。** `dsh-client-ui-workspace` 的
   `UiWorkspaceService.connectBlank()` 把「这个工作区正在进行的创建」缓存在 `connecting`
   map 里，只在 `finally` 里删（`src/client/navigation.ts`）。于是后续每一次「新建会话」都
   搭在同一个死 promise 上，表现就是点了完全没反应。
4. **只有刷新能解开。** `connecting` 是客户端内存状态，页面一重建就没了——所以重新打开网页
   立刻恢复正常，而宿主侧（会话存储、工作区注册表）一直是好的。

## 插件做的事

两条，都只作用于页面同源、方法 POST、路径落在 `/api` 通道下、正文是字符串的请求：

| 机制 | 值 | 作用 |
| --- | --- | --- |
| 兜底超时 | `UNARY_TIMEOUT_MS = 3s` | 任何情况下请求都会 settle，上游 `finally` 随之清掉 `connecting`，下一次点击就是新请求 |
| 唤醒重发 | `WAKE_GAP_MS = 1s` | 用「墙钟 vs 单调钟」识别整机睡醒，立刻中止在途请求并用新连接重发一次，睡醒后第一次点击就能成功 |
| 探测周期 | `PROBE_INTERVAL_MS = 250ms` | 睡醒后最多约 1.25s 被发现；周期必须明显小于唤醒阈值，否则检测延迟接近两倍阈值 |

睡醒判定：macOS 上 `Date.now()` 含休眠、`performance.now()` 不含，所以睡醒后墙钟会比单调钟
明显多走。若某个浏览器两者都不含休眠，判定恒为 false，退化到 3s 兜底（仍能自愈，只是慢）。
另外 `visibilitychange`（回到可见）与 `pageshow`（从往返缓存恢复）也会触发一次放行。

两个阈值有先后关系：兜底超时必须大于睡醒判定，否则睡醒那条路还没轮到就先被超时截断了
（`rules.test.mjs` 里有断言守着）。

**3s 的代价**：create / rename / pin / 排序这类 unary 调用都是毫秒级，3s 绰绰有余；但极端大的
会话 fork、全库搜索这类可能超过 3s，会被先中止再重发一次，重发仍超时就报错。若实测被误杀，
把 `UNARY_TIMEOUT_MS` 调到 8–10s 即可（它只是保险丝，真正让睡醒后立刻恢复的是 1s 的唤醒判定）。

## 边界与副作用

- **只拦 unary POST。** 流式 WebSocket、静态资源、`FormData` 上传（正文不可重放）都不碰。
- **重发一次，不无限重试。** 调用方自己取消（`signal.aborted`）时不重发。
- **可能多出一个空白会话。** 万一某次创建其实已在宿主侧成功、只是响应丢在死连接上，重发会
  再建一个空白会话。DSH 的「新建会话」本来就会复用空白会话，因此这个多余行会在下次使用时
  被回收。这是本插件唯一的可见副作用。
- **不改上游。** 插件在页面层包 `globalThis.fetch`，卸载时只撤自己这一层（期间被别的补丁
  又包了一层就保留外层）。

## 安装与验证

```bash
node --check lib/client.js && node test/run-all.mjs   # 13 项：规则 8 + 行为 5
```

装进 profile 后需要让 dsh 重新合成启动图（`ds restart`）才生效。

验证顺序：

1. 打开页面，控制台执行 `fetch('api/session/create', {method:'POST', body:'{}'})`，能看到请求
   带上 `AbortSignal`（或用一个会超时的假端点观察 30s 后 reject）；
2. 正常建一个会话，确认功能没被破坏；
3. 合上盖子睡一觉再唤醒，直接点「新建会话」，应当一次就成功。

## 相关文件

| 文件 | 内容 |
| --- | --- |
| `index.ts` | 宿主半部空实现，只为让 bundle 行可挂载 |
| `src/client.ts` | 浏览器半部：包 `fetch`、睡醒探测、卸载还原 |
| `src/rules.ts` | 纯判定：拦哪条请求、可重放性、睡醒判定、何时重发 |
| `lib/client.js` | 打包产物（`window.__ModuleLoader__.load` 形态），`src/*` 的手工等价版 |
