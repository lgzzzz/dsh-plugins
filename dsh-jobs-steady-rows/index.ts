/**
 * 宿主半部：空实现；行为全在浏览器半部（src/client.ts）。
 *
 * 1 秒门槛与输出锚定都只作用于浏览器里那一份 roster 视图与面板滚动位置，宿主侧不需要任何改动：
 * 模型侧的 job 语义（超时转后台、job_output、job_kill）一律不碰。
 */
export const name = 'dsh-jobs-steady-rows'

export function apply(): void {}
