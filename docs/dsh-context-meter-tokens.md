# dsh-context-meter-tokens（已退役）

本包已退役为**无副作用兼容空壳**。原来的上下文占用 Token 数读数（圆环 + `300K/500K`、悬停
提示、明细面板、隐藏上游 `ContextMeter` 的样式）已与首 token 时长、性能与用量锁定一起并入
[`dsh-performance-context-usage`](dsh-performance-context-usage.md)。

本包现在只保留目录、`package.json` 与 `cordis.patch.yml`，让已挂载它的 profile 链接不断开；
宿主与客户端 `apply` 都是空实现，不再注册任何槽位、样式或界面元素。它不会覆盖
`dsh-performance-context-usage` 的功能，也不会产生界面副作用。

-----

## 从 profile 移除旧壳

`dsh-performance-context-usage` 仍在 profile 中启用时，直接卸载本包即可（功能不变）：

```bash
dsh plugin --profile web remove dsh-context-meter-tokens
```

或在「设置 → 插件」里卸载 `dsh-context-meter-tokens`；卸载后页面若仍显示旧条目，刷新一次即可。
本仓库不改 `~/.dsh/profile`；上面的移除由用户手动执行。移除本包不会改变 `dsh-performance-context-usage`
提供的 TTFT、上下文 Token 数与「性能与用量」锁定。

-----

## 参考

- 合并后的完整说明、交互、边界与验证：[`docs/dsh-performance-context-usage.md`](dsh-performance-context-usage.md)
- [仓库文档索引](README.md)
