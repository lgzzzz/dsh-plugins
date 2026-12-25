/**
 * 宿主与浏览器共用的最小协议：提示卡片的公开形状与同源 HTTP 路由。
 *
 * 只包含可以出现在浏览器里的字段——**永远没有密码**。工具调用的命令文本、
 * 目录与主机名是给用户核对并授权用的，不是秘密。
 */

/** 同源 API 前缀与两个端点。 */
export const API_PREFIX = '/root-password-api'
export const PENDING_PATH = `${API_PREFIX}/pending`
export const ANSWER_PATH = `${API_PREFIX}/answer`

/** 一次回答请求的最大字节数（密码上限 1024 字符，其余是 JSON 外壳）。 */
export const MAX_ANSWER_BODY_BYTES = 16 * 1024

/** 密码最大字符数；更长的输入在请求入口就被拒绝。 */
export const MAX_PASSWORD_LENGTH = 1024

/** 卡片类型：需要密码，或只需要确认（root 用户 / 免密 sudo）。 */
export type PromptKind = 'password' | 'confirm'

/** 用户对提示卡片做出的动作。 */
export type PromptAction = 'submit' | 'confirm' | 'cancel'

/** 确认卡片的由来：当前已是 root，或 sudo 无需密码。 */
export type PromptReason = 'root' | 'passwordless'

/** 请求 `sudo_bash` 的会话与代理；只用于在卡片上标明来源。 */
export interface PromptRequester {
  readonly sessionId: string
  /** 会话标题投影；取不到时省略，客户端用短 session id。 */
  readonly sessionTitle?: string | undefined
  /** 代理名：根为 `lead`，子代理为路径名；取不到时省略。 */
  readonly agentName?: string | undefined
  readonly agentKind: 'main' | 'subagent'
  /** 子智能体创建时生成的标签（subagent 工具的 description）；主智能体或取不到时省略。 */
  readonly subagentLabel?: string | undefined
  /** 子代理的直接父会话。 */
  readonly parentSessionId?: string | undefined
}

/** 一张等待用户处理的卡片；`GET /root-password-api/pending` 里返回的公开形状。 */
export interface PromptView {
  /** 随机的提示标识；只用于本次回答。 */
  readonly id: string
  readonly kind: PromptKind
  /** 模型给出的简短用途说明（仅供参考；执行的以命令为准）。 */
  readonly description: string
  /** 将要执行的完整命令，逐字显示在卡片里。 */
  readonly command: string
  /** 命令将在其中执行的工作目录。 */
  readonly cwd: string
  /** 远程执行主机的显示名；本机为 `null`。 */
  readonly hostLabel: string | null
  /** 登录用户（sudo 密码通常是这个用户的密码，不是固定叫 root）。 */
  readonly user: string
  /** 第几次密码尝试（1 起）；确认卡片为 1。 */
  readonly attempt: number
  /** 最多允许的密码尝试次数；确认卡片为 1。 */
  readonly maxAttempts: number
  /** 上一次尝试失败时 sudo 的错误摘要；仅用于提示用户重试。 */
  readonly lastError: string | null
  /** 确认卡片的原因；密码提示为 `null`。 */
  readonly reason: PromptReason | null
  /** 提示创建时间（毫秒时间戳）。 */
  readonly createdAt: number
  /** 服务器计算时距超时的剩余毫秒数；卡片用它做本地倒计时。 */
  readonly remainingMs: number
  /** 发起本次 sudo_bash 的会话/代理；无法确定时为 null。 */
  readonly requester: PromptRequester | null
}

/** `GET /root-password-api/pending` 的响应体。 */
export interface PendingResponse {
  readonly prompts: readonly PromptView[]
}

/** `POST /root-password-api/answer` 的请求体。 */
export interface AnswerRequest {
  readonly id: string
  readonly action: PromptAction
  /** 仅 `action: 'submit'` 携带；确认与取消不带密码。 */
  readonly password?: string
}

/** 失败响应统一形状。 */
export interface ApiFailure {
  readonly ok: false
  readonly error: { readonly code: string; readonly message: string }
}

/** 成功响应。 */
export interface ApiSuccess {
  readonly ok: true
}
