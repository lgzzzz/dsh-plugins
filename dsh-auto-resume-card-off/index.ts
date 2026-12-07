// 宿主半部:空实现;两件事都在别处完成 —— 卡片遮蔽在浏览器半部(src/client.ts),
// 续跑策略在本包的 cordis.patch.yml 里随 bundle 一起合入,安装即生效。
export const name = 'dsh-auto-resume-card-off'
export function apply(): void {}
