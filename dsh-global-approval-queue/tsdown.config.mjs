/** 浏览器半部：`src/client/index.ts` → `lib/client.js`（共享预设产出 __ModuleLoader__ 的 CJS 工厂）。 */
import { clientBundle } from '../tsdown.client.mjs'

export default clientBundle('dsh-global-approval-queue', { entry: 'src/client/index.ts' })
