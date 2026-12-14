/**
 * `/` 技能列表：按整份列表的序号排序——显式声明的序号（frontmatter 的 `order:`）优先，
 * 没写序号的技能按调用面分段（模型可见在前，仅用户触发在后）。
 *
 * 唯一锚点是宿主服务 `sessionSkillCatalog`（`ctx.remote.skills` 的宿主面）的 `list`
 * 方法。Web 客户端 `/` 菜单的技能候选来自这个 `skills/list` Remote，并按宿主返回的
 * 顺序合并进文本搜索（见 @deepseek-ai/dsh-client-ui-skill：并列命中保持宿主顺序），
 * 所以在宿主侧按序号稳定重排 `skills`，就能同时影响 Web、终端等所有读这份 Remote
 * 的入口。分段判据只有 `modelInvocable`：能进入这份列表的技能都已按 `userInvocable`
 * 过滤过，`true` 即「模型也能看到」，`false` 即「只能由用户触发」。
 *
 * 排序键是技能文件 frontmatter 里的整数 `order:`（见 `orderOfSkillFile`）：写了就用它，
 * 没写时模型可见的技能记 0、仅用户触发的记 1。序号小的在前，同号保持宿主原有顺序
 * （技能注册表按名字排序）。于是小序号能把仅用户技能提到模型可见技能前面，大序号会把
 * 技能排到所有未写序号的技能之后；序号随技能文件走，不需要在插件里维护名单。模型侧
 * 技能目录不受影响；`/` 菜单输入查询后仍按文本搜索打分，本插件只决定同分时的宿主顺序。
 *
 * 序号在 `list` 时按需读取：条目带 `path` 的才读 frontmatter，读不到或没有 `order:` 的
 * 条目退回分段默认值，不影响列表本身。
 *
 * 补丁只改服务实例上的 `list`（不动原型），随本插件的 fiber 卸载还原；还原前核对
 * 当前方法仍是本插件的包装，避免覆盖别的插件事后的补丁。详见
 * docs/dsh-skill-list-model-first.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import type { SessionSkillCatalog, SkillListValue } from '@deepseek-ai/dsh-api-session-controller'

/** 插件标识（patch 行、诊断前缀共用，与包名一致）。 */
export const name = 'dsh-skill-list-model-first'

/** 诊断前缀：`dsh web` 的日志里能按它检索本插件的行。 */
const LOG_PREFIX = '[dsh-skill-list-model-first]'

/**
 * Cordis 在可追踪代理上暴露原始实例的符号。
 *
 * 通过 `ctx.get` / `ctx.inject` 拿到的服务是代理视图：读方法返回的是再包一层的
 * 调用视图，与写进实例的那个函数不是同一个引用。因此补丁的「是否仍是我们的包装」
 * 必须对着原始实例比较；`Symbol.for` 走全局符号注册表，不依赖运行时导入 cordis。
 */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/**
 * 取服务背后的原始实例；服务本身已是原始实例时原样返回。
 * @param service - 注入得到的服务（通常是 Cordis 代理视图）。
 * @returns 可安全读写自身属性的实例。
 */
function rawServiceOf<T extends object>(service: T): T {
  const raw: unknown = Reflect.get(service, CORDIS_ORIGINAL)
  return typeof raw === 'object' && raw !== null ? raw as T : service
}

/**
 * 一段技能只需要知道它是否也能被模型调用。
 * 用结构类型而不是 `SkillEntry`，测试与未来多出的字段都不受影响。
 */
export interface OrderableSkill {
  /** 技能名：序号按它挂到条目上。 */
  readonly name: string
  /** 与 `SkillEntry.modelInvocable` 同义：模型侧工具与目录是否也收录这条技能。 */
  readonly modelInvocable: boolean
  /** 技能正文文件路径；序号写在它的 frontmatter 里，没有路径的条目没有序号。 */
  readonly path?: string
}

/**
 * 从技能文件正文里读 frontmatter 的 `order:` 序号。
 *
 * 只认文件开头的 frontmatter 块和整数（可带引号与行尾注释）；其它写法视为没写序号，
 * 由调用方按 0 处理。frontmatter 里的未知键 DSH 会忽略，所以这个字段不改变技能本身。
 *
 * @param text - 技能文件全文。
 * @returns 序号；没有 frontmatter、没有该字段或不是整数时返回 undefined。
 */
export function orderOfSkillFile(text: string): number | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (frontmatter === null) return undefined
  const match = /^order:\s*['"]?(-?\d+)['"]?\s*(?:#.*)?$/m.exec(frontmatter[1])
  return match === null ? undefined : Number(match[1])
}

/**
 * 读取列表里各技能的序号：只读带 `path` 的条目，读失败按没写序号处理。
 *
 * @param skills - 宿主 `skills/list` 返回的技能摘要。
 * @param signal - 取消信号：调用方取消时读取一起中止。
 * @returns 技能名到序号的映射；没有序号的技能不在表里。
 */
export async function collectOrders(
  skills: readonly OrderableSkill[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, number>> {
  const orders = new Map<string, number>()
  await Promise.all(skills.map(async (skill) => {
    if (skill.path === undefined) return
    try {
      const order = orderOfSkillFile(await readFile(skill.path, { encoding: 'utf8', signal }))
      if (order !== undefined) orders.set(skill.name, order)
    } catch (error) {
      if (signal?.aborted === true) throw error
      // 读不到或不是文本：这条技能没有序号，列表照常返回。
    }
  }))
  return orders
}

/**
 * 稳定排序：显式序号优先；没写序号的技能按调用面分段（模型可见记 0、仅用户记 1）。
 *
 * 「稳定」指排序键相同的技能保留输入顺序，因此宿主的按名字排序在原处保留；
 * 排列结果与入参逐项相同时原样返回，不制造新数组。
 *
 * @param skills - 宿主 `skills/list` 返回的技能摘要。
 * @param orders - 技能名到序号的映射；缺省时退化为纯分段（模型可见在前）。
 * @returns 重排后的技能摘要；位置没有变化时就是入参本身。
 */
export function orderSkills<T extends OrderableSkill>(
  skills: readonly T[],
  orders: ReadonlyMap<string, number> = new Map(),
): readonly T[] {
  // 没写序号的技能退回分段默认值：模型可见 0、仅用户 1，因此模型可见的仍排在仅用户的前面。
  const rank = (skill: T): number => orders.get(skill.name) ?? (skill.modelInvocable ? 0 : 1)
  const ordered = [...skills].sort((left, right) => rank(left) - rank(right))
  // 位置没有变化时返回原数组：已经排好（含纯分段）的列表走这里。
  return ordered.every((skill, index) => skill === skills[index]) ? skills : ordered
}

/**
 * 补住 `sessionSkillCatalog.list`：业务结果不变，只调整 `skills` 的先后次序。
 *
 * 用 `ctx.inject` 现取服务：没有挂载 `dsh-api-session-controller` 的组合里本插件
 * 静默不生效，而不是把整个 Host 卡在缺失依赖上。
 *
 * @param ctx - 宿主根上下文。
 */
export function apply(ctx: Context): void {
  ctx.inject(['sessionSkillCatalog'], (scope) => {
    const service = scope.sessionSkillCatalog
    const raw = rawServiceOf(service)
    scope.effect(() => {
      // 从原始实例取原型方法：代理视图读到的是包一层的调用视图，不能用来比较引用，
      // 也不能拿来做「是否已被替换」的判断。
      const original = raw.list
      // `this` 由网关在调用时绑定到带 `invocation` 的 Service 视图，必须原样透传，
      // 不能改成 bind(service)：那会让 `this.ctx.invocation` 失去本次调用。
      const patched = async function (
        this: unknown,
        request: Parameters<SessionSkillCatalog['list']>[0],
        signal: AbortSignal,
      ): Promise<SkillListValue> {
        const value = await original.apply(this, [request, signal])
        const orders = await collectOrders(value.skills, signal)
        const skills = orderSkills(value.skills, orders)
        if (skills === value.skills) return value
        // 保留值对象的其它字段（未来新增的返回字段不会被静默丢掉）。
        return { ...value, skills }
      }
      raw.list = patched
      return () => {
        // 只在当前方法仍是本次包装时还原，避免覆盖别的插件后装的补丁。
        if (raw.list === patched) raw.list = original
        else console.error(`${LOG_PREFIX} list 已被其它补丁替换，跳过还原`)
      }
    })
  })
}
