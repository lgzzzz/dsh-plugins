/**
 * 主会话（含 Lead 与团队成员等非 subagent 会话）的 all-prompts 标题 provider。
 *
 * 官方 SessionTitleService 只把 `source.kind === 'user'` 的 user/message 作为
 * `request.messages` 输入，主会话里的 `agent-message` 因此不会成为标题输入。
 * 本 provider 不依赖 `request.messages` 的文本：用 `session.readEvents()`
 * 取完整日志并用共享 collector 收集 user + agent-message，再按字节预算裁剪后直接调用辅助模型，
 * 返回给官方服务校验、写 `source.kind === 'provider'` 的 `session/title`。
 *
 * 官方 all-prompts 不检查 origin，subagent 若收到 live human user/message 也可能
 * 被调度到这里。此时本 provider 不调模型，只返回现有标题或确定性 fallback，真正
 * 的标题由子智能体直写控制器在 75ms 后生成，避免重复调用与覆盖。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  fallbackSessionTitle,
  type SessionTitleProvider,
  type SessionTitleProviderRequest,
} from '@deepseek-ai/dsh-session-title'
import type { ResolvedTitleSyncConfig } from './config.ts'
import { PROVIDER_ID } from './ids.ts'
import { collectTitleMessages, isSubagent } from './input.ts'
import { fitInput, parseTitle, systemPrompt } from './prompt.ts'
import type { TitleSyncExecute } from './sync.ts'

/** createMainTitleProvider 的依赖；execute 生产实现走 executeTitleLlm。 */
export interface MainTitleProviderOptions {
  /** 执行一次辅助模型标题请求（与子会话直写共享同一实现）。 */
  readonly execute: TitleSyncExecute
}

/**
 * 创建主会话 provider 对象（不注册；测试可直接拿 generate 调用）。
 * @param config - 校验后的统一配置。
 * @param options - 执行依赖。
 */
export function createMainTitleProvider(
  config: ResolvedTitleSyncConfig,
  options: MainTitleProviderOptions,
): SessionTitleProvider {
  return {
    id: PROVIDER_ID,
    automatic: 'all-prompts',
    async generate(request: SessionTitleProviderRequest) {
      const humanMessages = request.messages
      // 官方 service 的 validateResult 要求非空 messageSeqs；没有人类输入时无从校验。
      if (humanMessages.length === 0) {
        throw new Error('dsh-session-title-sync: provider request has no human messages')
      }

      if (isSubagent(request.session)) {
        // 不给 subagent 调模型：真正标题由直写控制器（75ms debounce）生成。
        // 返回现有标题或 fallback 只是为了让官方服务校验通过、不报错。
        const messageSeqs = humanMessages.map(message => message.seq)
        if (request.currentTitle !== undefined) {
          return { title: request.currentTitle.title, messageSeqs }
        }
        const fallback = fallbackSessionTitle(
          humanMessages[0]!.text,
          config.fallbackMaxWords,
          config.fallbackMaxBytes,
        )
        if (fallback.length === 0) {
          throw new Error('dsh-session-title-sync: subagent request has no title input')
        }
        return { title: fallback, messageSeqs }
      }

      // 全量日志（不只 request.messages）：user 与 agent-message 都是标题输入。
      // 用 readEvents() 而非已弃用的 snapshotEvents()。
      const messages = collectTitleMessages(await request.session.readEvents())
      request.signal.throwIfAborted()
      // 锚点只认 provider 来源的当前标题；fallback/user 不锚定。
      const anchor = request.currentTitle?.source.kind === 'provider'
        ? request.currentTitle.title
        : undefined
      let fitted = fitInput(messages, {
        currentTitle: anchor,
        maxInputBytes: config.maxInputBytes,
      })

      // 只把 request.messages 里存在、且确实进入模型输入的人类 seq 交给 service 校验；
      // agent-message 不合法，不能出现在 messageSeqs 中。
      const humanSeqs = new Set<number>(humanMessages.map(message => message.seq))
      let messageSeqs: SessionSeq[] = []
      const seen = new Set<number>()
      for (const message of fitted.messages) {
        if (message.sourceKind !== 'user' || !humanSeqs.has(message.seq) || seen.has(message.seq)) continue
        seen.add(message.seq)
        messageSeqs.push(message.seq)
      }
      // 当前窗口没有可引用的人类输入（只剩 agent-message，或全量 framing 为空）时，
      // 单独用最后一条人类消息重新 fitInput；引用必须实际进入模型输入。单独仍放
      // 不下（或截断后无有效文本）则抛错跳过，不再引用未使用的人类 seq。
      if (messageSeqs.length === 0) {
        const lastHuman = humanMessages[humanMessages.length - 1]!
        fitted = fitInput([{
          seq: lastHuman.seq,
          text: lastHuman.text,
          sourceKind: 'user',
        }], {
          currentTitle: anchor,
          maxInputBytes: config.maxInputBytes,
        })
        if (fitted.messageSeqs.length === 0) {
          throw new Error('dsh-session-title-sync: last human message does not fit maxInputBytes')
        }
        messageSeqs = [lastHuman.seq]
      }

      const prepared = {
        system: systemPrompt(
          config,
          anchor !== undefined,
          fitted.messages.length < messages.length || fitted.truncated,
        ),
        input: fitted.input,
        messageSeqs,
      }
      const response = await options.execute(request, prepared)
      return {
        title: parseTitle(response, config.maxTitleBytes),
        messageSeqs,
        model: response.model,
      }
    },
  }
}

/**
 * 注册主会话 provider；返回 SessionTitleService.register 的 disposer（随插件卸载）。
 * @param ctx - 宿主 Context（需 sessionTitle 服务）。
 * @param config - 校验后的统一配置。
 * @param execute - 共享辅助模型执行函数。
 * @returns 取消注册并等待在途 provider 调用收尾的 disposer。
 */
export function registerMainTitleProvider(
  ctx: Context,
  config: ResolvedTitleSyncConfig,
  execute: TitleSyncExecute,
): () => Promise<void> {
  return ctx.sessionTitle.register(createMainTitleProvider(config, { execute }))
}
