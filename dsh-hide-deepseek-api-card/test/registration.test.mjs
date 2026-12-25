/**
 * 注册契约：槽键、注册键、route id、标记属性与注册选项。
 *
 * 这一层决定标记元素落在哪张卡片里，纯值断言就够：注册键错一位，标记就挂到别的提供方
 * 卡片上（或哪张都不挂），页面表现是「DeepSeek API 还在」。
 *
 * 运行：`node test/registration.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  DEEPSEEK_API_PROVIDER,
  MARKER_ATTRIBUTE,
  REGISTRATION_KEY,
  SLOT,
  registrationOptions,
} from '../src/registration.ts'
import { check, checkTrue, finish } from './helpers.mjs'

console.log('--- R① 槽与键 ---')
check('目标是设置页的提供方卡片子槽', SLOT, 'settings.models.provider-card')
check('注册键是 DeepSeek API 行的适配器命名空间', REGISTRATION_KEY, 'llm-deepseek')
check('DeepSeek API 的路由 id', DEEPSEEK_API_PROVIDER, 'deepseek-official')

console.log('--- R② 标记属性 ---')
check('标记是 data-* 属性', MARKER_ATTRIBUTE.startsWith('data-'), true)
checkTrue('标记名带插件前缀', MARKER_ATTRIBUTE.startsWith('data-dsh-'))
check('标记属性名', MARKER_ATTRIBUTE, 'data-dsh-models-page-hide-deepseek-api')

console.log('--- R③ 注册选项 ---')
const options = registrationOptions()
check('注册选项', options, { name: SLOT, key: REGISTRATION_KEY })
check('没有 id（不是列表槽）', options.id, undefined)
check('没有 order（不是列表槽）', options.order, undefined)
check('没有 locale 座位（没有可见文案）', options.locale, undefined)

finish()
