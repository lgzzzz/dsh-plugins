/**
 * 浏览器半部的可见文案：注册在 Client locale 的 `root-password` 命名空间下。
 *
 * 文案只描述界面；命令、目录、主机名与 sudo 错误文本由宿主提供并原样显示（React 转义）。
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** 字典命名空间。 */
export const NS = 'root-password'

/** 简体中文字典。 */
export const zh = {
  cardTitlePassword: '以 root 权限运行命令',
  cardTitleConfirm: '确认以 root 权限运行',
  cardTitleApproval: '确认工具调用',
  approvalToolLabel: '工具',
  approvalRequesterLabel: '请求来源',
  approvalNoReason: '模型没有提供这次工具调用的说明。',
  approvalCommandLabel: '将执行的命令',
  approvalParamsLabel: '工具参数',
  approvalParamsEmpty: '（无参数）',
  approvalRawArguments: '原始参数',
  approvalArgTruncated: '…（已截断，共 {total} 字符）',
  approvalParamsShowAll: '展开全部参数',
  approvalParamsHideAll: '收起全部参数',
  approvalAllowOnce: '允许一次',
  approvalReject: '拒绝',
  approvalRejectCountdown: '拒绝 ({seconds}s)',
  approvalWaiting: '等待审批',
  approvalRisks: '风险提示',
  cuaRiskTitle: '自动电脑操作风险提示',
  cuaRiskNotice: '智能体只能访问你已授权的应用，并可在后台读取应用内容、操作应用。\n\n网络游戏、即时通讯等应用可能对自动化操作有所限制。违反相关规则可能导致你在该应用中的账号被暂停使用或封禁。\n\n请自行承担使用风险。如需停止自动化操作，可随时点击 DeepSeek Harness 中的停止按钮。',
  approvalRememberChoice: '记住我的选择',
  approvalRememberForApp: '记住对此应用的选择',
  approvalFailed: '提交这个审批失败，它可能已在别处被处理。',
  requesterMain: '主智能体',
  requesterSubagentLabel: '子智能体',
  approvalQueuePlaceholder: '该审批已在全局等待队列中处理。',
  introPassword: 'sudo 需要用户 {user} 的密码。输入后先验证密码，再以 root 运行下面这条命令。',
  introConfirmRoot: '当前已是 root 用户。确认后将在 {target} 直接运行下面这条命令。',
  introConfirmPasswordless: 'sudo 无需密码。确认后将在 {target} 运行下面这条命令。',
  targetLabel: '目标',
  localTarget: '本机',
  remoteTarget: '远程主机 · {name}',
  cwdLabel: '目录',
  descriptionLabel: '用途（模型描述）',
  commandLabel: '将完整执行的命令',
  attemptLabel: '第 {attempt} / {max} 次尝试',
  lastErrorLabel: '上次 sudo 返回：{message}',
  passwordLabel: 'sudo 密码',
  passwordPlaceholder: '输入 sudo 密码',
  passwordRequired: '请输入 sudo 密码。',
  showPassword: '显示密码',
  hidePassword: '隐藏密码',
  show: '显示',
  hide: '隐藏',
  submit: '验证并运行',
  confirm: '确认运行',
  cancel: '取消',
  submitting: '正在提交…',
  remaining: '剩余 {time}',
  expired: '等待输入已超时',
  queued: '还有 {count} 个等待中的请求',
  insecure: '当前页面使用明文 HTTP，密码会以明文经过网络。建议通过 HTTPS 或本机地址访问 DSH。',
  warning: '以 root 身份运行的命令不受工作区沙箱限制，请先核对完整命令。',
  errorSubmit: '提交失败，请重试。',
  errorSubmitDetail: '提交失败：{message}',
  errorNetwork: '无法连接到 DSH，请检查页面连接后重试。',
  offline: '无法连接 DSH，正在重试…',
} as const

/** 字典键。 */
export type RootPasswordKey = keyof typeof zh

/** 英文字典；键与中文一一对应。 */
export const en: Record<RootPasswordKey, string> = {
  cardTitlePassword: 'Run command as root',
  cardTitleConfirm: 'Confirm root access',
  cardTitleApproval: 'Confirm tool call',
  approvalToolLabel: 'Tool',
  approvalRequesterLabel: 'Requested by',
  approvalNoReason: 'The model gave no description for this tool call.',
  approvalCommandLabel: 'Command to run',
  approvalParamsLabel: 'Tool parameters',
  approvalParamsEmpty: '(no parameters)',
  approvalRawArguments: 'Raw arguments',
  approvalArgTruncated: '… (truncated, {total} characters total)',
  approvalParamsShowAll: 'Show all parameters',
  approvalParamsHideAll: 'Hide all parameters',
  approvalAllowOnce: 'Allow once',
  approvalReject: 'Reject',
  approvalRejectCountdown: 'Reject ({seconds}s)',
  approvalWaiting: 'Waiting for approval',
  approvalRisks: 'Risks',
  cuaRiskTitle: 'Computer use risks',
  cuaRiskNotice: 'The agent can access only apps you approve, and can read and control them in the background.\n\nOnline games, messaging apps, and other apps may restrict automation. Violating their rules could result in your account with that app being suspended or banned.\n\nProceed at your own risk. To stop automated control at any time, press Stop in DeepSeek Harness.',
  approvalRememberChoice: 'Remember my choice',
  approvalRememberForApp: 'Remember my choice for this app',
  approvalFailed: 'Could not submit this approval. It may already have been handled elsewhere.',
  requesterMain: 'Main agent',
  requesterSubagentLabel: 'Subagent',
  approvalQueuePlaceholder: 'This approval is handled in the global wait queue.',
  introPassword: 'sudo needs the password for {user}. The password is verified first, then the command below runs as root.',
  introConfirmRoot: 'This user is already root. The command below runs on {target} after you confirm.',
  introConfirmPasswordless: 'sudo does not require a password. The command below runs on {target} after you confirm.',
  targetLabel: 'Target',
  localTarget: 'Local machine',
  remoteTarget: 'Remote host · {name}',
  cwdLabel: 'Directory',
  descriptionLabel: 'Purpose (model description)',
  commandLabel: 'Full command to run',
  attemptLabel: 'Attempt {attempt} of {max}',
  lastErrorLabel: 'Previous sudo response: {message}',
  passwordLabel: 'sudo password',
  passwordPlaceholder: 'Enter the sudo password',
  passwordRequired: 'Enter the sudo password.',
  showPassword: 'Show password',
  hidePassword: 'Hide password',
  show: 'Show',
  hide: 'Hide',
  submit: 'Verify and run',
  confirm: 'Confirm and run',
  cancel: 'Cancel',
  submitting: 'Submitting…',
  remaining: '{time} remaining',
  expired: 'Timed out waiting for input',
  queued: 'More requests waiting: {count}',
  insecure: 'This page uses plain HTTP, so the password would cross the network unencrypted. Use HTTPS or a local address to access DSH.',
  warning: 'Commands run as root are not restricted by the workspace sandbox. Check the full command first.',
  errorSubmit: 'Submission failed. Try again.',
  errorSubmitDetail: 'Submission failed: {message}',
  errorNetwork: 'Cannot reach DSH. Check the page connection and try again.',
  offline: 'Cannot reach DSH; retrying…',
}

/** 组件接收的翻译函数。 */
export type Translate = (key: RootPasswordKey, params?: Record<string, string | number>) => string


declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'root-password': RootPasswordKey
  }
}
