# dsh-proxy

Split routing for DSH. Rules are structured data (`{ default, rules[] }`), not a
text DSL: the agent writes them through `proxy_routing_write`, verifies them
with `proxy_routing_check` and `proxy_route_explain`, and an upstream
Xray-core binary executes them.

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
- Compiles rules into Xray `routing.rules[]` and validates the whole config
  with `xray -test` before restarting the core. A rejected config rolls the
  rules and the running core back to the previous good version.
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
and simulation work without it; starting the core reports the missing binary.
If you rely on `geosite:` / `geoip:` values, point `geoDir` at the directory
that holds `geosite.dat` / `geoip.dat` (empty means `<DSH_HOME>/proxy/geo`);
a kernel installed with its own asset directory keeps using it when `geoDir`
has no `.dat` files.

## Startup

Loading the plugin resolves the binary and — when `autoStart` is on (the
default) and a node is selected — starts the kernel with the saved rules.
Unloading stops it. Set `autoStart: false` to keep the kernel stopped until the
panel's start button or `POST /proxy-api/core` starts it. Without a selected
node auto-start does nothing. A missing binary or a failed start — including
SOCKS / HTTP ports already in use — is written to the log, and the panel's
start button remains the retry path. Rules and simulation do not depend on the
kernel either way.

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

Five read-only tools are always available; the five that change or prove rules
and subscriptions appear only after the `proxy-routing` skill loads. Those five
carry most of the tool schema — roughly 2.4k tokens between `check` and `write`
alone — and their results (the difference between `uncertain`, `opaque`, and
`missing`, what `patch` means, when a write rolls back, what removing a
subscription does to rules) only make sense once the skill's instructions are
in context.

| Tool | Available | Effect |
|---|---|---|
| `proxy_status` | always | Core state, ports, rule count, current throughput, today's traffic, last error |
| `proxy_nodes_list` | always | Configured exits (redacted) and subscriptions |
| `proxy_latency_test` | always | TCP handshake latency to one node or all exits |
| `proxy_routing_read` | always | Current rule set, compiled preview, available exits |
| `proxy_traffic_read` | always | Recent connections: which exit each host or IP actually used |
| `proxy_routing_check` | after `proxy-routing` | Validate a candidate rule set without saving |
| `proxy_route_explain` | after `proxy-routing` | Simulate one flow against the saved rules |
| `proxy_routing_write` | after `proxy-routing` | Save a rule change; applies it with rollback |
| `proxy_subscription_add` | after `proxy-routing` | Import a subscription URI list, once or updated |
| `proxy_subscription_remove` | after `proxy-routing` | Remove a subscription and its nodes; `force` when rules still use them |

Every tool declares a 30-second cooperative timeout. When it expires, DSH
aborts the tool's signal and the plugin stops the in-flight work — subscription
downloads, TCP latency probes, `xray -test`, or a kernel restart — so the call
returns a timeout instead of waiting indefinitely. A rule write cancelled while
applying rolls the saved rules back to the previous set.

`proxy_route_explain` predicts; `proxy_traffic_read` reports what the kernel
did. The access log only covers connections through the plugin's SOCKS/HTTP
ports, reveals no HTTPS path, and records only an IP when the client resolves
DNS itself — sniffing may still have routed on the SNI, but the log cannot show
that domain.

Activation comes from either entry point: a model `skill` call, or the user's
own `/proxy-routing` message. A native-mode session keeps the declarations in
its request header, so resume and fork stay unlocked; a PTC session records
only `run_code`, and the skill says to load it again when the tools are
missing. Set `toolExposure: 'always'` in the plugin config to expose all ten
tools unconditionally.

## Skills

The plugin ships two skills.

- `proxy-routing` is model-invocable and user-invocable (`/proxy-routing`). It
  carries the rule semantics, templates, and traps, and is the condition that
  unlocks the five rule-changing and subscription tools.
- `ttft-node-selection` is user-only (`/ttft-node-selection`). It measures the
  time to first byte each exit actually delivers to the OpenCode Go and Command
  Code streaming endpoints, ranks exits by median, then writes the winners into
  the routing rules. Its candidates are every node in the current inventory,
  whichever subscription it came from, plus a direct (`direct`) baseline to
  show whether the service needs a proxy at all: neither the skill body nor its
  script names a node or a subscription, so adding or removing subscriptions
  needs no skill change. It never enters the model catalog and the `skill` tool
  cannot load it: the measurement starts a separate Xray process, spends real
  API calls, and edits routing rules, so it must start from a user message.

`ttft-node-selection` reads `assets/ttft-node-selection.md` on every load; its
script lives in `assets/ttft-node-selection/scripts/ttft.mjs`, the skill's base
directory. It is a bundled-tier skill: a skill with the same name in
`.agents/skills/` or `$DSH_HOME/skills` wins over this one, so remove that copy
to use the packaged skill.

## Panel

Sidebar entry「分流路由」 opens on the Connections tab, which is first in the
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
Nodes are matched by `protocol + server + port + credential`, so re-importing a
subscription keeps both.

Everything that a person reads shows a friendly label: the rule row's exit
column shows the policy (代理 / 直连 / 拦截) and the node name comes after the
rule name, exit dropdowns list node names, and the node list shows names.
Diagnostics and logs name the offending exit the same way. The tag stays the
stable identifier because the tag is what `geosite:`-class values cannot be,
what survives a name edit, and what the kernel config refers to; renaming the
node changes the label, not the rule.
