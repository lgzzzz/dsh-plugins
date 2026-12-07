// 宿主半部：空实现。浏览后端由 cordis.patch.yml 插入的 `directory-picker-browse-backend`
// 行挂载；实际行为全在浏览器半部（src/client.ts）。
export const name = 'dsh-directory-picker-browse'
export function apply(): void {}
