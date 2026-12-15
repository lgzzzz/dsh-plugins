/** 浏览器半部：`src/client/index.tsx` → `lib/client.js`（共享预设产出 __ModuleLoader__ 的 CJS 工厂）。 */
import { clientBundle } from '../tsdown.client.mjs'

export default clientBundle('dsh-code-intel', { entry: 'src/client/index.tsx' })
