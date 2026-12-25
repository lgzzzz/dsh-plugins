# 审核结果：dsh-database-workbench 真实 MySQL 修复轮（ed8aaac）

> **给正在编写单元测试的团队**：本目录是三方独立审核的汇总。请按 [`ACTION-ITEMS.md`](#) 逐条处理——上半部分是**需要改代码**的问题，下半部分是**需要写测试**的缺口清单。
> **本轮不再修改代码**（用户已明确）：审核方只出结论，修复由你们做。

---

## 1. 被审核对象

| 项目 | 值 |
|---|---|
| 仓库 | `/Users/lz/dsh-plugins` |
| 插件 | `dsh-database-workbench` |
| 提交 | `ed8aaac 修复真实 MySQL 验证发现的问题`（基线 `808a6c0`，已推送 `origin/main`） |
| 规模 | 18 文件改动（+2048 / −256）+ 4 个新增测试文件 + 4 个既有测试调整 |
| 门禁 | `tsc --noEmit` 0 错误；`node --test test/*.test.mjs` **298 pass / 0 fail**；`node --check lib/client.js` + `check-bundle` + `check-css` 通过 |
| 修复来源 | 真实 MySQL 26.10.0 实例验证出的 P1×4 / P2×16 / P3×7，见 `/private/tmp/mysql-live-audit/REPORT.md` |

审核由三支独立团队完成，**互相不知情**，只读仓库、不改任何文件：

| 报告 | 关注点 | 结论 |
|---|---|---|
| [`REVIEW-1-regression.md`](REVIEW-1-regression.md) | 回归与契约验证：逐条缺陷复跑 + 全量测试 + 调用方破坏 | **有条件通过** |
| [`REVIEW-2-redteam.md`](REVIEW-2-redteam.md) | 红队：对修复后的防线做对抗测试 | **防线变强但未封死** |
| [`REVIEW-3-quality.md`](REVIEW-3-quality.md) | 代码质量、契约一致性、测试有效性 | **必须修改后合并** |

---

## 2. 总体判断

**4 个 P1 全部真实修复**（有真实 MySQL 证据、有能捕获缺陷的回归测试），298 测试全绿，产物与源码一致，无调试残留、无越权改动。

但审核发现了**三类需要处理的问题**：

1. **P1-2 的同类残余**（M1）：`SET autocommit=1` 会隐式提交在途事务，但信封仍说「本次脚本没有留下变更」——正是 P1-2 要消灭的那种误导。现有测试完全没覆盖这个形态。
2. **联审共同确认的 3 条高危绕过**（RT-01 / RT-02 / RT-03）：恒真 WHERE 的等价表达式、`/script` 路径没有行数上限、MySQL 可执行注释里的会话语句导致串库/串会话。
3. **「已修」里有 4 条只修了一半**（P3-2 / P3-3 / P3-6 / P2-4），以及 **3 条未修**（P2-7 / P2-14 / P3-7）。

---

## 3. 三方结论一致性（交叉验证）

两条被**两支团队独立**发现、证据一致的项，可信度最高，应优先处理：

| 问题 | 回归团队编号 | 红队编号 | 交叉验证 |
|---|---|---|---|
| MySQL 可执行注释 `/*!50000 … */` 里的 `USE`/`SET` 不触发连接销毁 → 串库/串会话 | N-1 [P2] | RT-03（高） | 双方都复现：写请求静默进错库 / 用户变量跨请求泄漏 |
| `maxAffectedRows` 只在 `data.execute` 传入，`/script` 与 `useTransaction:false` 均可绕过 | N-2 [P2] | RT-02（高）+ RT-08 | 双方都复现：600 行改写静默落库 |

---

## 4. 文件说明

```
review-dsh-db-connections/
├─ README.md            ← 本文件（索引与总体判断）
├─ ACTION-ITEMS.md      ← 统一的待办清单（改代码 + 补测试），按优先级排
├─ REVIEW-1-regression.md   ← 回归与契约验证（含逐条缺陷状态表）
├─ REVIEW-2-redteam.md      ← 红队对抗（含仍可绕过清单与最小复现）
└─ REVIEW-3-quality.md      ← 代码质量与契约一致性（含必须修改项、契约破坏、文档清单）
```

三份报告的原始证据与复跑脚本仍在 `/private/tmp/`（未入仓）：

| 目录 | 内容 |
|---|---|
| `/private/tmp/review/regression/` | 复跑日志、`probe-e2e.mjs`（17/17）及 6 类探针 |
| `/private/tmp/review/redteam/` | `a1b-where-live.mjs`、`a13-script-limit.mjs`、`a4b-crossdb-live.mjs`、`a2c-afterend.mjs`、`a10*-routine-session.mjs`、`regress/t*.new.out` |
| `/private/tmp/review/quality/` | `oldrepo/`（从 `808a6c0` 导出的旧实现）、新旧测试对跑结果、分类/脱敏/值转换差分 |
| `/private/tmp/mysql-live-audit/` | 上一轮审计的 5 份 FINDINGS 与全部脚本 |
| `/private/tmp/fix-*/` | 四个修复团队的真实库验证脚本与日志（含 `fix-driver/live-check.log` 36 PASS） |

> 提醒：`test/mysql-live-fixes.test.mjs:6` 的注释引用了 `/private/tmp/fix-driver/live-check.mjs` 这个环境专属路径，脚本没入仓 → 证据不可复跑、注释会腐烂（质量审核 S7 附带项）。

---

## 5. 环境（复跑用）

- 真实 MySQL **26.10.0**，`127.0.0.1:33306`，账号 `dshtester / dshtest_pw`（对 `dshtest_%` 有全权限）
- 数据目录/socket：`/private/tmp/mysqltest/`（root 走 socket 空密码）
- 服务器现在**仍在运行**；停：`kill "$(cat /private/tmp/mysqltest/mysql.pid)"`
- 现有库：`dshtest_main`（夹具）、`dshtest_a/b/c/d`、`dshtest_io`、`dshtest_fix_*`、`dshtest_rt*`（审核用，可清理）

---

## 6. 给测试团队的三点提示

1. **不要只测「修复生效」，要测「修复的边界」**：三份报告里的 RT-01/RT-02/RT-03/RT-05、M1、N-6 都是现有 298 个测试**覆盖不到**的形态（恒真表达式的等价写法、`/script` 入口、可执行注释、`SET autocommit`、复合块层数）。
2. **真实 MySQL 才能真正验的项**：现有 `test/*.test.mjs` 用假驱动/纯函数覆盖；`mysql-live-fixes.test.mjs` 虽断言了传给 mysql2 的参数，但真正的中断/KILL/切库/会话销毁只有真实库能证。建议把 `/private/tmp/fix-driver/live-check.mjs` 收进 `test/live/`。
3. **被改过的 4 个既有测试**（`client-fixes`、`connections-store-fixes`、`data-fixes`、`sql-cr-and-approval-fixes`）质量审核已逐条核对：各只红了 1 条且属正当契约变更（`'-5` → `-5`、base64 → `0x<hex>`、`sslmode=bogus` 由静默回落 → 报错、MySQL 注释 `\r` → `\n`），**没有顺手弱化其它断言**。
