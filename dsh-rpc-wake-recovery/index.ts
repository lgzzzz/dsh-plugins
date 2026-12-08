// 宿主半部：空实现；实际行为全在浏览器半部（src/client.ts）。
// 这里保持可加载的宿主插件形态，客户端半部由 dsh.client.platform=web 注册进浏览器 roster。
export const name = 'dsh-rpc-wake-recovery'
export function apply(): void {}
