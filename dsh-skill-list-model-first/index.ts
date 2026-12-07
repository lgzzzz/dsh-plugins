/**
 * `/` 技能列表：模型可见的技能排在前半段，仅限用户触发的技能排在后半段。
 *
 * 唯一锚点是宿主服务 `sessionSkillCatalog`（`ctx.remote.skills` 的宿主面）的 `list`
 * 方法。Web 客户端 `/` 菜单的技能候选来自这个 `skills/list` Remote，并按宿主返回的
 * 顺序合并进文本搜索（见 @deepseek-ai/dsh-client-ui-skill：并列命中保持宿主顺序），
 * 所以在宿主侧把 `skills` 稳定分成两段，就能同时影响 Web、终端等所有读这份 Remote
 * 的入口。分段判据只有 `modelInvocable`：能进入这份列表的技能都已按 `userInvocable`
 * 过滤过，`true` 即「模型也能看到」，`false` 即「只能由用户触发」。
 *
 * 两段内部保持宿主原有顺序（技能注册表按名字排序），不做二次排序；模型侧技能目录
 * 不受影响——它只收 `modelInvocable` 的技能，段内顺序未变；`/` 菜单输入查询后仍按
 * 文本搜索打分，本插件只决定同分时的宿主顺序。
 *
 * 补丁只改服务实例上的 `list`（不动原型），随本插件的 fiber 卸载还原；还原前核对
 * 当前方法仍是本插件的包装，避免覆盖别的插件事后的补丁。详见
 * docs/dsh-skill-list-model-first.md。
 */
import type { Context } from '@deepseek-ai/cordis'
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
  /** 与 `SkillEntry.modelInvocable` 同义：模型侧工具与目录是否也收录这条技能。 */
  readonly modelInvocable: boolean
}

/**
 * 稳定分段：`modelInvocable` 为 true 的技能在前，false 的在后。
 *
 * 「稳定」指两段各自保留输入顺序，因此宿主的按名字排序在段内原样保留；列表本来
 * 就只含一段（全为模型可见或全为仅用户可触发）时原样返回，不制造新数组。
 *
 * @param skills - 宿主 `skills/list` 返回的技能摘要。
 * @returns 分段后的技能摘要；无需分段时就是入参本身。
 */
export function orderSkills<T extends OrderableSkill>(skills: readonly T[]): readonly T[] {
  const modelVisible: T[] = []
  const userOnly: T[] = []
  for (const skill of skills) {
    if (skill.modelInvocable) modelVisible.push(skill)
    else userOnly.push(skill)
  }
  // 只有一段时没有任何位置变化：返回原数组，避免无意义的分配。
  if (modelVisible.length === 0 || userOnly.length === 0) return skills
  return [...modelVisible, ...userOnly]
}

/**
 * 补住 `sessionSkillCatalog.list`：业务结果不变，只调整 `skills` 的段落。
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
        const skills = orderSkills(value.skills)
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
