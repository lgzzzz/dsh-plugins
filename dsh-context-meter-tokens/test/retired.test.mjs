/**
 * 退役兼容空壳：宿主与客户端入口都是无副作用空实现，构建产物不含槽位注册、样式或旧功能。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply as hostApply, name as hostName } from '../index.ts'
import { check, checkFalse, checkTrue, finish, loadClientArtifact, platformRequire, pluginRoot } from './helpers.mjs'

console.log('--- A 宿主空壳 ---')
check('宿主导出 name', hostName, 'dsh-context-meter-tokens')
check('宿主 apply 无副作用并返回 undefined', hostApply(), undefined)

console.log('--- B 客户端产物 ---')
const registration = loadClientArtifact()
check('模块 id', registration.id, 'dsh-context-meter-tokens')
const plugin = registration.factory((specifier) => platformRequire(specifier))
check('导出 name', plugin.name, 'dsh-context-meter-tokens')
check('不再声明 inject', plugin.inject, undefined)
checkTrue('apply 是函数', typeof plugin.apply === 'function')

let serviceReads = 0
plugin.apply({
  get: () => {
    serviceReads += 1
    throw new Error('退役壳不应读取服务')
  },
})
check('apply 不读取任何服务', serviceReads, 0)

console.log('--- C 产物不含旧功能 ---')
{
  const source = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  checkFalse('不含 dock 槽', source.includes('conversation.composer.dock'))
  checkFalse('不含旧上下文控件标记', source.includes('data-dsh-context-meter-tokens'))
  checkFalse('不含旧样式注入', source.includes('dsh-context-meter-tokens__root'))
  checkFalse('不含设置行锁', source.includes('settings.general.group.display.item'))
}

console.log('--- D 退役源码不再含旧模块 ---')
{
  const source = readFileSync(join(pluginRoot, 'src', 'client.tsx'), 'utf8')
  checkFalse('客户端源码不注册槽位', source.includes('slots.register'))
  checkFalse('客户端源码不安装样式', source.includes('installStyleTag'))
  checkFalse('客户端源码不读投影', source.includes('useProjection'))
}

finish()
