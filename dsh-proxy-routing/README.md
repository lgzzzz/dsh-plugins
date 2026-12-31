# dsh-proxy-routing

Split routing for DSH. Rules are structured data (`{ default, rules[] }`), not a
text DSL: the agent writes them through `proxy_routing_write`, verifies them
with `proxy_routing_check` and `proxy_route_explain`, and an upstream
Xray-core binary executes them. One temporary rule set with
`proxy_routing_temp` sits in front of them until its TTL expires.

## What it does

- Starts the kernel as soon as the plugin loads once a node is selected
  (`autoStart`, default `true`) and stops it on unload. A missing binary, no
  selected node, occupied ports, or a rejected config never blocks loading;
  rule editing and simulation keep working.
- Checks every 3 seconds (`watchdogIntervalMs`, `0` disables) that the kernel
  is still alive and restarts it when it died — a crash, or a process that is
  still there but no longer listening. A kernel you stopped yourself stays
  stopped. Repeats use exponential backoff (60s cap) so a kernel that cannot
  come back does not spam the log every cycle.
- Stores rules, nodes, and the selected exit in the storage domain `dsh_proxy`
  (rules and selection in the domain's global record; nodes and subscriptions
  in tables), so nothing is written into the workspace.
- Keeps one subscription at a time. A successful import replaces every existing
  subscription and node — standalone nodes included — with the nodes of the
  new subscription; a failed or rejected import (download, parse, empty result,
  cancel, or a replacement that fails validation) leaves the old inventory
  untouched. Importing and removing never restart the
  kernel, so the new inventory takes effect after the next restart.
- Tests node availability and latency by starting a temporary Xray instance and
  requesting a test URL through each node (default
  `https://www.gstatic.com/generate_204`, configurable with `probeUrl`). A node
  counts as available when the response head is 2xx or 3xx; each node times out
  after 5 seconds, all nodes are probed concurrently, and the temporary
  instance uses its own loopback ports without touching the running kernel,
  rules, or selected node. Opening the Nodes tab runs one round automatically
  and shows per-node results, the available/total summary, and the test URL.
- Caches latency results in the `dsh_proxy` storage domain as a redacted
  `latency` record `{ url, testedAt, results }` that survives plugin reloads
  and restarts. Entering the Nodes tab shows the cached results sorted by
  latency while a fresh round runs in the background: available nodes with a
  numeric `ms` come first in ascending order, then available nodes without
  `ms`, then unavailable nodes, then nodes without a result; inventory order
  breaks ties and orders each group. A full round replaces the cache, a subset
  round merges by node id and keeps the old results of untested nodes,
  inventory changes prune entries for removed nodes, and empty, unknown-node,
  or cancelled rounds leave the cache unchanged. The same view is readable as
  `state.latency` on `/proxy-api/state` and as `latency` on `proxy_nodes_list`.
- Tracks a rule whose `out` pointed at a removed node tag as `invalid: true`.
  Invalid is independent of `enabled`: the rule keeps its original `out` and
  `enabled` state, but is skipped by compilation and simulation. It is repaired
  only by writing an available exit as `out` and passing `invalid: false`
  explicitly; the repair keeps `enabled` as it was. A new node with the same
  tag does not revive the rule.
- Compiles rules into Xray `routing.rules[]` and validates the whole config
  with `xray -test` before restarting the core. A rejected config rolls the
  rules and the running core back to the previous good version.
- Holds at most one temporary rule in front of the permanent rules, set or
  cleared through `proxy_routing_temp`. It is stored separately in the
  `dsh_proxy` domain with an absolute expiry, survives plugin reloads until
  then, and is applied to a running core automatically when set, cleared, or
  expired.
- Passes `geoDir` to the kernel as `XRAY_LOCATION_ASSET` when it contains
  `.dat` files, so `geosite:` / `geoip:` / `ext:` data placed there is what the
  kernel actually loads.
- Simulates one flow against the current rules, reporting the matching rule and
  why the earlier ones were skipped.
- Appends one line per connection to `<dataDir>/access.log` — destination host
  or IP plus the exit the kernel actually used — and exposes it in the panel's
  Connections tab and through `proxy_traffic_read`. The log is local and can be
  turned off with `accessLog: false`.
- Reads the kernel's own byte counters from a local-only Unix socket
  (`<dataDir>/stats.sock`) and shows the current up / down throughput in the
  Session panel's 「流量」 section, together with today's up / down totals. The
  totals are accumulated per local calendar day into
  `<dataDir>/traffic-daily.json`, kept indefinitely, and listed day by day in the
  panel's Usage tab. The socket carries Xray's `StatsService`; the plugin
  speaks the couple of gRPC messages it needs itself, so no extra port is
  opened and no dependency is added.
- Never downloads a binary, never binds anything but `127.0.0.1`, never changes
  the system proxy, and never routes DSH's own model API traffic.

## Requirements

An `xray` binary. Either install one (`brew install xray`) or set
`coreBinary` in the plugin config to an absolute path. Rule editing, checking,
and simulation work without it; starting the core reports the missing binary,
and a latency test reports `缺少 xray` for every node. If you rely on
`geosite:` / `geoip:` values, point `geoDir` at the directory
that holds `geosite.dat` / `geoip.dat` (empty means `<DSH_HOME>/proxy/geo`);
a kernel installed with its own asset directory keeps using it when `geoDir`
has no `.dat` files.

## Configuration

Defaults live in `cordis.patch.yml`. Options are described next to the behavior
they affect: `coreBinary` and `geoDir` under Requirements, `autoStart` under
Startup, `watchdogIntervalMs` under Watchdog, `toolExposure` under Tools, and
`accessLog` under What it does; `socksPort` and `httpPort` default to `10808`
and `10809`.

`probeUrl` is the URL requested through each node by `proxy_latency_test` and
the Nodes tab's latency test. It defaults to
`https://www.gstatic.com/generate_204`. Only absolute `http` and `https` URLs
are accepted; an empty, malformed, relative, or other-scheme value falls back
to the default, and a fragment is dropped.

## Startup

Loading the plugin resolves the binary and — when `autoStart` is on (the
default) and a node is selected — starts the kernel with the saved rules.
Unloading stops it. Set `autoStart: false` to keep the kernel stopped until the
panel's start button or `POST /proxy-api/core` starts it. Without a selected
node auto-start does nothing. A missing binary or a failed start — including
SOCKS / HTTP ports already in use — is written to the log, and the panel's
start button remains the retry path. Rules and simulation do not depend on the
kernel either way.

Before auto-start, startup normalizes saved state idempotently: it removes nodes
whose `subscriptionId` points at a missing subscription, keeps standalone nodes
without a subscription, recalculates the subscription's `nodeCount`, and
repairs a dangling selected node (the first remaining node, or none). If the
store holds several subscriptions, only the most recently updated one is kept
(ties by `addedAt`, then id); the other subscriptions and their nodes are
removed. Rules that pointed at any removed node tag become invalid, an affected
`default` falls back to `proxy` or `direct`, and an affected temporary rule is
cleared together with its timer.

## Watchdog

Once booted, the plugin checks the kernel every `watchdogIntervalMs`
(`3000` by default, `0` turns it off). Each check is two TCP handshakes, so it
is cheap. The distinction that matters:

- **A kernel you stopped stays stopped.** Stopping from the panel or
  `POST /proxy-api/core {"action":"stop"}` records the intent, and the watchdog
  only revives kernels that are *supposed* to run. If a stop lands while a
  watchdog restart is still in flight, the restart yields to it: the kernel that
  just came up is stopped again and the stop is recorded as your intent, so the
  next cycle will not revive it either. The intent is re-checked *after* each
  probe, because a probe is a few hundred milliseconds in which you can press
  stop.
- **A kernel that died is restarted.** A process that exited, or one that is
  still alive but no longer listening on the SOCKS / HTTP ports, gets restarted
  in the next cycle. A dead port has to be seen twice so one slow probe cannot
  kill a healthy kernel. Measured against real xray 26.11.9: recovery after
  `SIGKILL` took 3024ms, one interval.
- **Failures back off.** Restart failures wait `interval × 2^(n-1)` up to 60
  seconds. The check itself keeps running every interval; only the action is
  delayed, so the log does not fill up with the same error every 3 seconds.

A kernel that never started on its own (no selected node, missing binary,
occupied ports) is not retried by the watchdog — that remains the job of
auto-start and the panel's start button.

## Tools

Five read-only tools are always available; the six that change or validate rules,
temporary rules, and subscriptions appear only after the `proxy-routing` skill
loads. Those six carry most of the tool schema — roughly 2.4k tokens between
`check` and `write` alone — and their results (the difference between
`uncertain`, `opaque`, and `missing`, what `patch` means, when a write rolls
back, how temporary rules expire, what invalidates a rule and how it is
repaired, what a subscription import replaces, what removing a subscription
with `force` does) only make sense once the skill's instructions are in
context.

| Tool | Available | Effect |
|---|---|---|
| `proxy_status` | always | Core state, ports, effective rule counts (`ruleCount`, `enabledRuleCount`, `invalidRuleCount`; temporary rule included), current temporary rule, current throughput, today's traffic, last error |
| `proxy_nodes_list` | always | Configured exits (redacted), subscriptions, and the latency cache view `latency: { url, testedAt, results }` (redacted results in current inventory order; `testedAt` is `null` when there is no valid cache) |
| `proxy_latency_test` | always | Request the test URL through one node or all exits via a temporary Xray instance: a 2xx/3xx response head means available; all nodes run concurrently with a 5-second per-node timeout; returns `{ results, message, url, testedAt }` with `ms` or `error` per node, and writes the latency cache (full replacement for all nodes, merge by node id for a subset; `testedAt` is `null` when nothing was tested) |
| `proxy_routing_read` | always | Current permanent rule set (rules carry `invalid` when failed), active temporary rule, compiled preview, available exits |
| `proxy_traffic_read` | always | Recent connections: which exit each host or IP actually used |
| `proxy_routing_check` | after `proxy-routing` | Validate a candidate permanent rule set without saving; the active temporary rule is included in front; an invalid rule warns (`rule/invalid`) instead of failing on its old exit |
| `proxy_route_explain` | after `proxy-routing` | Simulate one flow against the effective rules; the temporary rule comes first; invalid rules are skipped with a warning |
| `proxy_routing_write` | after `proxy-routing` | Save a permanent rule change; applies it with rollback; leaves the temporary rule in place; repairing an invalid rule needs an available exit plus explicit `invalid: false` |
| `proxy_routing_temp` | after `proxy-routing` | Set or clear the single temporary rule; applies immediately to a running core and expires after `ttlSeconds` |
| `proxy_subscription_add` | after `proxy-routing` | Replace the inventory with the nodes of one subscription URI list; failure keeps the old subscription and nodes; never restarts the kernel |
| `proxy_subscription_remove` | after `proxy-routing` | Remove the subscription and its nodes; `force` when rules, the temporary rule, or `default` still use them; `force` invalidates affected rules, rewrites `default`, and clears an affected temporary rule; `keepNodes` keeps nodes as standalone; never restarts the kernel |

Every tool declares a 30-second cooperative timeout. When it expires, DSH
aborts the tool's signal and the plugin stops the in-flight work — subscription
downloads, latency probes (terminating the temporary instance and removing its
config), `xray -test`, or a kernel restart — so the call
returns a timeout instead of waiting indefinitely. A rule write cancelled while
applying rolls the saved rules back to the previous set. `proxy_latency_test`
probes all selected nodes concurrently with a 5-second per-node limit plus at
most 5 seconds of temporary-instance startup, so per-node results are returned
before the outer 30-second tool timeout; cancelling stops the temporary
instance, deletes its config file, and leaves the latency cache unchanged.

`proxy_route_explain` predicts; `proxy_traffic_read` reports what the kernel
did. The access log only covers connections through the plugin's SOCKS/HTTP
ports, reveals no HTTPS path, and records only an IP when the client resolves
DNS itself — sniffing may still have routed on the SNI, but the log cannot show
that domain.

`proxy_status` reports `ruleCount` as every effective rule (the temporary rule
included), `enabledRuleCount` as valid rules that are not disabled, and
`invalidRuleCount` as invalid rules. A valid disabled rule contributes only to
`ruleCount`; an invalid rule contributes to `invalidRuleCount` and `ruleCount`,
never to `enabledRuleCount`, even when `enabled` is true.

Activation comes from either entry point: a model `skill` call, or the user's
own `/proxy-routing` message. A native-mode session keeps the declarations in
its request header, so resume and fork stay unlocked; a PTC session records
only `run_code`, and the skill says to load it again when the tools are
missing. Set `toolExposure: 'always'` in the plugin config to expose all eleven
tools unconditionally.

## Subscriptions and invalid rules

The plugin keeps one subscription. `proxy_subscription_add` downloads or parses
the new subscription before touching saved state, and only a result with at
least one node enters the replacement. On success it deletes every existing
subscription and every existing node, including standalone nodes kept by
`keepNodes`, so only the new subscription's nodes remain. The selected node
becomes the first node of the new subscription, and new ids and tags are
allocated against an empty inventory. A failed download, parse, empty result,
or cancellation — or a replacement whose resulting rules fail validation —
leaves the old subscription and nodes as they were. Import and removal
serialize with rule writes under the same rule mutation lock, and a failure
while writing rolls back to the saved snapshot as far as possible. Importing
never restarts the kernel: the result says the change takes effect after a
restart.

Rules whose `out` was a removed node tag become `invalid: true`. Their `out` and
`enabled` are preserved; rules targeting `proxy`, `direct`, or `block` are
unaffected. An invalid rule may therefore carry an exit that no longer exists,
and it does not take part in compilation, semantic coverage, or flow simulation
even when `enabled` is true. `proxy_routing_read` and `proxy_routing_check`
return the rules with `invalid: true`; `proxy_routing_check` reports
`rule/invalid` warnings without failing (`valid` stays true), and
`proxy_route_explain` skips invalid rules with a warning. `enabled: false` stays
a deliberate pause: both states are skipped, but `invalid` is a separate flag,
and clearing invalid does not enable a disabled rule.

An invalid rule is repaired only by writing an `out` that is available now and
explicitly passing `invalid: false`. Omitting `invalid`, or changing `out`,
`enabled`, `name`, or position without that explicit repair, leaves the rule
invalid. The repair request is rejected when the new `out` is not an available
exit; when accepted, `enabled` is kept as it was, so a rule disabled before the
repair stays disabled. Writing `invalid: true` on a normal or new rule is
ignored, and `invalid: false` on a normal rule is normalized away; only invalid
rules persist `invalid: true`. A replacement import that recreates a node with
the same tag does not clear the flag — the rule still needs an explicit repair.

When a removed tag was the `default`, it falls back to `proxy` or `direct`.
When an active temporary rule targeted a removed tag, removing the subscription
without `force` is refused; `force: true` or a replacement import clears the
temporary rule and cancels its timer.

`proxy_subscription_remove` keeps its `id`, `keepNodes`, and `force` options.
Without `force`, it refuses while rules, the temporary rule, or `default` still
reference the removed exits and lists the affected rule ids. With `force`, the
affected rules become invalid in the same way — keeping their `out` and
`enabled` — instead of being disabled and rewritten. The result reports
`invalidatedRules`, `previousDefault`,
`temporaryRuleAffected`, `temporaryRuleCleared`, `selectedNode`, and
`diagnostics`; invalidated rules carry the `subscription/rule-invalidated`
diagnostic. `keepNodes: true` deletes only the subscription record and keeps
its nodes as standalone nodes, so no rules are invalidated. Removal never
restarts the kernel.

`proxy_subscription_add` reports the outcome fields alongside the kept
`added`, `updated`, `skipped`, `errors`, `subscription`, `sample`, and
`message`: `removedSubscriptions`, `removedNodeCount`, `invalidatedRules`,
`previousDefault`, `temporaryRuleAffected`, `temporaryRuleCleared`,
`selectedNode`, and `diagnostics`. `updated` is always `0` because every import
replaces the inventory; rules it invalidates also carry the
`subscription/rule-invalidated` diagnostic, and a cleared temporary rule carries
`subscription/temporary-rule-cleared`.

## Temporary rules

One temporary rule can sit in front of the permanent rule set — for example to
send a host through a different exit for the next hour without editing saved
rules. Set and clear it with `proxy_routing_temp`; permanent rules and
`proxy_routing_write` stay untouched.

- **Set and clear.** `action: "set"` requires `match`, `out`, and `ttlSeconds`
  (an integer from 1 to 604800 seconds, at most 7 days); `name` and `reason`
  are optional. An omitted `name` is derived from the exit category only:
  `临时 → 代理` for `proxy` or any node exit, `临时 → 直连` for `direct`, and
  `临时 → 拦截` for `block`. `action: "clear"` removes the current temporary
  rule, ignores the rule fields, and also succeeds when none exists.
- **One active rule.** At most one temporary rule is active at a time. A new
  `set` replaces the previous one; `clear` removes it.
- **Precedence.** While active, the temporary rule is prepended to the
  permanent rules and wins over them: a flow it matches stops there instead of
  consulting the permanent rules. `proxy_routing_read` returns it separately
  as `temporaryRule` (or `null`) and keeps `rules` permanent-only. The
  temporary rule cannot be edited with `proxy_routing_write`, and a permanent
  write never clears it.
- **Persistence and absolute expiry.** The rule is stored as its own record in
  the `dsh_proxy` storage domain with an absolute `expiresAt` (the set time
  plus `ttlSeconds`). It survives plugin reloads and host restarts until
  that instant; an expired record is never treated as active, even before its
  timer fires.
- **Automatic apply and expiry.** Setting or clearing a temporary rule applies
  the effective rule set to a running core right away; if applying fails, the
  previous temporary state is restored. While the core is `starting`, the
  change is saved and the effective config is applied automatically once
  startup settles to running; a startup that fails or is stopped leaves the
  change saved. When the core is stopped or in error state, the change is only
  saved and the result says so — a temporary rule never starts a core. At
  expiry the record is removed automatically; a running core receives the
  effective config without the temporary rule, and a core that is still
  starting gets the same apply once startup settles. If that apply fails, the
  core is stopped so the expired rule cannot keep routing; the watchdog (when
  enabled) then revives it with the current rules. Expiry never starts a
  stopped core.
- **Read, check, explain.** `proxy_routing_read` returns `temporaryRule` as a
  view with `id`, `name`, `match`, `out`, `outLabel`, `createdAt`, `expiresAt`,
  and `expiresInSeconds`; its `compiled` summary and diagnostics cover the
  effective rule set. `proxy_status` returns the active temporary rule in
  `temporaryRule`, counts it in `ruleCount`, and counts it in
  `enabledRuleCount` when enabled (temporary rules are always enabled and never
  invalid).
  `proxy_routing_check` validates a candidate permanent rule set
  with the active temporary rule in front, and `proxy_route_explain`
  simulates against the effective routing: temporary rule first, then the
  permanent rules.
- **Subscriptions.** Removing a subscription whose node the active temporary
  rule targets is refused — the result flags the affected temporary rule —
  unless `force: true` is passed. Both `force: true` and a successful
  replacement import clear the affected temporary rule and cancel its timer, so
  no record or timer is left pointing at a missing exit. Permanent rules
  invalidated by the inventory change are skipped during compilation and
  simulation.

## Skills

The plugin ships one skill.

- `proxy-routing` is model-invocable and user-invocable (`/proxy-routing`). It
  carries the rule semantics, templates, and traps, and is the condition that
  unlocks the six rule-changing, temporary-rule, and subscription tools. Its
  text also covers the invalid state and repair flow, single-subscription
  replacement, and `force` removal invalidating rules.

## Panel

Sidebar entry「代理分流」 opens on the Connections tab, which is first in the
tab bar; the other tabs hold the 30-day usage list, the rules list, the node
inventory, and the log tail, newest line first. In the rules tab the
default-exit dropdown sits on the left of a row above the list, with
check / apply / reset pushed to the right.
Every rule row has the same order: enable, up / down, remove, policy badge
(代理 / 直连 / 拦截), rule name with its match, then the node name — the node
always follows the rule name, whether the rule pins a node in `out` or goes
through the `proxy` alias. The default-exit dropdown lists concrete nodes plus
`direct` / `block`, not the `proxy` alias. Rule names follow
`<subject> → <policy>` (e.g. `GitHub → 代理`, `国内域名 → 直连`); the policy word
is never a node name or a latency, so renaming or switching a node leaves the
rule label untouched.

When a temporary rule is active, the rules tab shows a read-only notice above
the controls: its name, match summary, target, and the local time it expires
with the remaining time, together with the reminder that it takes precedence
over permanent rules and is removed automatically at expiry. The notice has no
clear button; clear the rule with `proxy_routing_temp`.

An invalid rule row is rendered separately from the disabled state: it carries
a `失效` badge and style, shows its old exit as a hint instead of the `代理`
policy badge, and offers a 「选择可用出口」 dropdown listing the current exits.
Picking an exit sets the new `out` and sets `invalid` to `false` in the local
draft without touching `enabled`; a rule that was disabled stays disabled after
the repair. The enable checkbox stays independent and only changes `enabled`,
never clearing `invalid`.

The Nodes tab holds the single subscription. When one exists, the import
controls show a warning before replacing it: the current subscription and all
nodes are deleted, rules referencing old nodes become invalid and need an
available exit to recover, and the change takes effect after the kernel
restarts. The submit button reads 「导入并替换」 and performs the replacement
directly. A successful import refreshes the panel from `/state` even when a
rule draft was dirty, resetting the draft, dirty flag, and diagnostics to the
server snapshot while keeping the returned message; a failed import leaves the
draft untouched.

The Nodes tab orders nodes by latency: available nodes with a numeric `ms`
first in ascending order, then available nodes without `ms`, then unavailable
nodes, then nodes without a result; inventory order breaks ties and orders each
group, and cached results for nodes outside the current inventory are ignored.
Entering the tab with nodes in stock shows the cached results and test URL from
`/state.latency` immediately and automatically starts one fresh round; the
round also re-runs when the node set changes (for example after an import).
While a round is in flight, the previous results and ordering stay visible: the
summary reads 「正在重新测试… · 上次结果：{ok} / {total} 个节点可用」 plus the test
URL (or 「正在测试节点可用性与延迟…」 when no cached result exists yet), rows with
a cached result keep their old status, and rows without one read 「测试中…」.
When the round completes, each row shows 「可用 · 120 ms」 or
「不可用 · <reason>」, the header shows the available/total summary and the test
URL, and the new results replace both the displayed results and the persisted
cache. A new round never clears the previous results before it completes, and
results are persisted in the latency cache, so they survive a page reload and
plugin restart. The 「重新测试」 button starts a manual round (disabled while a
round is in flight). Testing is independent of the panel's write operations
(kernel start/stop and subscription import stay usable), and it never changes
rules, the selected node, or the running kernel.

The Connections tab reads `GET /proxy-api/traffic` and lists one row per
access-log line: time, inbound, destination and verdict (proxied / direct /
blocked). Proxied rows also show the node that was used; direct and blocked
rows show no exit. Filtering runs on the host, so the summary
covers the whole in-memory window rather than the visible page. Records survive
a kernel restart for the life of the plugin; the file itself is capped at 8MiB
and truncated before the kernel starts only when it exceeds that.

The panel is React 18 rendered inside the host slots: `src/client.tsx` registers
the sidebar entry, the `main` panel and the Session panel's 「流量」 section,
`src/ui/` holds the components, styles (CSS Modules), fetch layer and
dictionaries, and `src/ui/use-proxy-panel.ts` / `src/ui/use-traffic.ts` own
polling and writes (`src/ui/use-usage.ts` fetches the 30-day window). Text goes
through `ctx.locale`; controls are written against the `--dsw-alias-*` tokens
rather than importing host primitives, except buttons, which are uniformly
black with white text.

## Throughput and daily usage

The Session panel's 「流量」 section shows four rows: the current up and down
rates first, then today's up and down totals. They refresh every two seconds
from `GET /proxy-api/state` → `status.usage` / `status.traffic`. The host
samples the kernel's own `inbound>>>{socks,http}>>>traffic>>>{uplink,downlink}`
counters once a second through `<dataDir>/stats.sock`. The rate is the
difference between the last two samples; every difference is also added to the
current local calendar day in `<dataDir>/traffic-daily.json`.

Daily totals survive kernel restarts and plugin reloads. Counters that go
backwards after a restart only reset the baseline, so no negative or duplicate
traffic is recorded. The file keeps every recorded day and is written at most
every 30 seconds, plus once when the plugin unloads — a crash loses at most the
last half minute. `GET /proxy-api/usage?days=30` returns the 30-day display window (missing days
filled with 0) and feeds the panel's Usage tab, which lists newest first and
draws one bar per day.

The numbers are **whole-kernel throughput** through the plugin's SOCKS and HTTP
ports: proxied and direct traffic both count, and traffic that bypasses the
proxy ports is invisible. Rates are `—` until the second sample (about a second
after the kernel starts) and whenever the kernel is stopped, with the reason
shown underneath. Sampling failures are reported the same way instead of
showing a stale rate. Daily totals cover only the time the plugin was sampling:
nothing is reconstructed for periods when the kernel or the plugin was not
running.

## Exit names and tags

Each node carries two strings. The **tag** is the exit name: an ASCII slug
derived from the node name, unique across the inventory, and the value rules
store in `out` (and the value compiled into the Xray outbound tag). The **name**
is what the subscription called the node, in whatever script and emoji it used.
A replacement import assigns ids from `protocol + server + port + credential`
against an empty inventory and builds tags from node names, uniquified within
the new inventory; it does not update nodes in place. A recreated node can end
up with the same tag, but rules pointing at that tag were invalidated by the
replacement and stay invalid until repaired explicitly.

Everything that a person reads shows a friendly label: the rule row's exit
column shows the policy (代理 / 直连 / 拦截) and the node name comes after the
rule name, exit dropdowns list node names, and the node list shows names.
Diagnostics and logs name the offending exit the same way. The tag stays the
stable identifier because the tag is what `geosite:`-class values cannot be,
what survives a name edit, and what the kernel config refers to; renaming the
node changes the label, not the rule.
