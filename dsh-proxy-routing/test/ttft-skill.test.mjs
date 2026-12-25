/**
 * 第二个技能（`ttft-node-selection`）的 provider 契约：只给用户调用、落在 bundled 兜底档、
 * 正文与脚本各只有资产一处来源、已中止的查询以 `AbortError` 收场、未声明的名字直接报错。
 *
 * 这些是不看代码看不出来的约定：改成模型可见会让每个会话的目录都带上整篇正文；
 * rank 写高了会盖过用户自己写的同名技能；正文与脚本分家时，`resourceBase` 里的相对路径就断了。
 */

import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import { provider } from '../src/ttft-skill.ts'
import { check, checkEqual, finish } from './helpers.mjs'

console.log('ttft-skill: 候选身份')

checkEqual(provider.name, 'dsh-proxy-routing', 'provider 名与插件名一致（注册表按它查重）')

const candidates = await provider.list({})
checkEqual(candidates.length, 1, '只提供一条候选')
const [candidate] = candidates

checkEqual(candidate.name, 'ttft-node-selection', '技能名')
checkEqual(candidate.provider, provider.name, '候选的 provider 字段必须等于 provider 名')
checkEqual(candidate.source, 'bundled', '来源记为 bundled')
checkEqual(
  candidate.invocation,
  { modelInvocable: false, userInvocable: true },
  '只给用户：不进模型目录，模型无法用 skill 工具加载',
)
check(candidate.description.length > 0, '描述非空：注册表把空描述当错误')
checkEqual(candidate.rank, BUNDLED_SKILL_RANK, 'rank 取 BUNDLED_SKILL_RANK，同名用户技能优先')
checkEqual(candidate.resourceBase?.kind, 'directory', '相对资源指向插件自带的技能目录')

console.log('ttft-skill: 正文与脚本')

const bodyPath = fileURLToPath(new URL('../assets/ttft-node-selection.md', import.meta.url))
const body = await readFile(bodyPath, 'utf8')
check((await stat(bodyPath)).size > 0, '正文资产存在且非空')

const skill = await provider.get(candidate, {})
checkEqual(skill.name, candidate.name, '取回的技能名与候选一致')
checkEqual(skill.provider, provider.name, '取回的 provider 名与候选一致')
checkEqual(skill.invocation, candidate.invocation, '调用策略原样带回')
checkEqual(skill.content, body, '正文逐字来自资产，没有第二份副本')
check(skill.content.startsWith('---') === false, '正文不带 frontmatter')
check(skill.content.includes('node scripts/ttft.mjs'), '命令按基准目录写相对脚本路径')
check(skill.content.includes('~/.dsh/skills/') === false, '正文不再引用用户技能目录')

console.log('ttft-skill: 节点与订阅无关')

check(/全部节点/.test(body), '正文说明候选是插件当前的全部节点')
check(body.includes('跨所有订阅'), '正文说明候选跨所有代理订阅')
check(!body.includes('01-2') && !body.includes('02-2') && !body.includes('01-16'), '正文不写死具体出口名')
check(body.includes('--nodes <'), '要缩候选时用占位出口名，不写死节点')
check(!/两个订阅|API 订阅/.test(body), '正文不把 API 提供方写成订阅')
check(!/两个订阅|API 订阅/.test(candidate.description), '描述不把 API 提供方写成订阅')
check(body.includes('直连（`direct`）基线'), '正文把直连列为候选基线')
check(body.includes('--nodes <第一名>,<第二名>,<第三名>,direct'), '决赛圈示例带直连')

const base = candidate.resourceBase.path
check(base.endsWith('/assets/ttft-node-selection/'), '基准目录是 assets/ttft-node-selection/')
const scriptPath = fileURLToPath(new URL('../assets/ttft-node-selection/scripts/ttft.mjs', import.meta.url))
const script = await readFile(scriptPath, 'utf8')
check((await stat(scriptPath)).size > 0, '配套脚本随资产分发')
check(script.startsWith('// 逐出口实测 TTFT'), '脚本是逐出口实测 TTFT 的实现')
check(script.includes('详见 ../../ttft-node-selection.md'), '脚本注释指向技能正文')
check(!script.includes('subscription'), '脚本不读订阅记录，候选与订阅来源无关')
check(!script.includes('01-2') && !script.includes('02-2') && !script.includes('01-16'), '脚本不写死具体出口名')
const skip = /const SKIP = new Set\(\[([^\]]*)\]\)/.exec(script)
check(skip !== null, '脚本声明候选过滤集合')
check(skip !== null && !skip[1].includes('direct'), '直连保留在候选里，不被过滤掉')
check(script.includes("labels.direct = '直连'"), '直连在结果表里显示为「直连」')

const roundsCap = /const ROUNDS_MAX = (\d+)/.exec(script)
check(roundsCap !== null, '脚本声明轮数上限')
checkEqual(Number(roundsCap?.[1]), 3, '轮数上限为 3：测量不做 4 轮以上')

const roundArgs = [...body.matchAll(/--rounds (\d+)/g)].map((m) => Number(m[1]))
check(roundArgs.length > 0, '正文给出带 --rounds 的示例命令')
check(roundArgs.every((n) => n <= 3), '正文里的 --rounds 都在 3 轮以内')

console.log('ttft-skill: 取消与未知名字')

await provider.get(candidate, { signal: AbortSignal.abort() }).then(
  () => check(false, '已中止的查询不应返回正文'),
  (error) => check(error.name === 'AbortError', '已中止的查询中止在磁盘读取上'),
)

await provider
  .get({ ...candidate, name: 'unknown-skill' }, {})
  .then(
    () => check(false, '未声明的技能名应报错'),
    (error) => check(/未知技能/.test(String(error)), '未声明的技能名直接报错，不回落到唯一正文'),
  )

finish('ttft-skill')
