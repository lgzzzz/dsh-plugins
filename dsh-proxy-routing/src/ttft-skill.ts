/**
 * 随插件分发的第二个技能：按真实请求的首字节耗时挑出口节点。
 *
 * 正文只有 `assets/ttft-node-selection.md` 一处来源，`get()` 每次按调用方的 signal 重读磁盘；
 * 脚本放在 `assets/ttft-node-selection/scripts/`，`resourceBase` 指向该目录，因此正文里的
 * `scripts/ttft.mjs` 按相对路径解析。
 *
 * 候选记为 bundled、rank 取 `BUNDLED_SKILL_RANK`：这是兜底档，`.agents/skills/` 或
 * `$DSH_HOME/skills` 下存在同名技能（工程 100/200、用户 400/500）时由那一份胜出。调用面只给
 * 用户（`modelInvocable: false`）：测量会起独立内核、发真实 API 请求并改分流规则，该由用户
 * 发起；这份长正文也不必进入每个会话的模型目录。
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import type { SkillCandidate, SkillDefinition, SkillLookupOptions, SkillProvider, SkillResourceBase } from '@deepseek-ai/dsh-skill'

/** provider 名与插件名一致：注册表按它查重，候选的 provider 字段也必须与它相同。 */
const PROVIDER = 'dsh-proxy-routing'

/** 技能名：用户消息里的 `/ttft-node-selection` 按它寻址。 */
const SKILL_NAME = 'ttft-node-selection'

/** `/` 菜单里显示的路由描述；本技能不进模型目录，模型侧看不到这段文字。 */
const SKILL_DESCRIPTION =
  '为 OpenCode Go 和 Command Code 两个 API 提供方挑「实际请求最快」的出口节点时使用：候选是插件当前导入的全部节点加直连基线，'
  + '不预设节点、也不关心它来自哪份订阅；给每个候选开独立本地入站、对这两个服务的真实端点发流式请求、按首字节耗时排序，'
  + '再把选中的出口写进分流规则并验证。只在要按真实链路而不是 TCP 握手挑节点时用；'
  + '只想知道节点通不通、延迟多少用 proxy_latency_test 就够，不需要本技能。'

/** 正文资产与相对资源根：按模块 URL 解析，因此与进程 cwd 无关。 */
const CONTENT_URL = new URL('../assets/ttft-node-selection.md', import.meta.url)
const RESOURCE_BASE: SkillResourceBase = {
  kind: 'directory',
  path: fileURLToPath(new URL('../assets/ttft-node-selection/', import.meta.url)),
}

/** 发现阶段只声明身份与调用策略，正文留在 `get()` 里读。 */
const CANDIDATE: SkillCandidate = {
  name: SKILL_NAME,
  description: SKILL_DESCRIPTION,
  invocation: { modelInvocable: false, userInvocable: true },
  provider: PROVIDER,
  source: 'bundled',
  rank: BUNDLED_SKILL_RANK,
  resourceBase: RESOURCE_BASE,
  locator: CONTENT_URL,
}

/** 自带技能的 provider；正文每次加载都重读资产，改正文不用重启插件。 */
export const provider: SkillProvider = {
  name: PROVIDER,
  list: () => Promise.resolve([CANDIDATE]),
  async get(candidate, options: SkillLookupOptions): Promise<SkillDefinition> {
    if (candidate.name !== SKILL_NAME) throw new Error(`dsh-proxy-routing: 未知技能 "${candidate.name}"`)
    return {
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      invocation: CANDIDATE.invocation,
      provider: PROVIDER,
      source: CANDIDATE.source,
      resourceBase: RESOURCE_BASE,
      content: await readFile(CONTENT_URL, { encoding: 'utf8', signal: options.signal }),
    }
  },
}
