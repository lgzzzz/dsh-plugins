/**
 * 浏览器半部的装配测试：直接把构建产物 `lib/client.js` 当模块加载，用替身 Context + 真实 React 验证。
 *
 * 覆盖五件事：
 *   1. 工厂只向模块表要 `react` / `react/jsx-runtime`，不夹带别的包；
 *   2. `apply` 注册三个槽位（侧栏 id 与主面板 key 都是 `proxy`，与宿主约定一致；
 *      另加会话面板里的「网速」一栏）；
 *   3. 中英词条键集合一致，切换语言后侧栏 thunk 立刻换文案；
 *   4. 样式走 CSS Modules：两条 `<style data-plugin>` 注入、选择器是哈希类名、没有全局 `.proxy-*`；
 *   5. 主面板能在真实 React 下渲染出首帧（加载占位用的是样式表里的哈希类名）。
 *
 * 需要先 `pnpm build`：测试读的是产物，不是源码 —— 产物才是宿主真正加载的东西。
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { runInThisContext } from 'node:vm'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { check, checkEqual, finish, pluginRoot } from './helpers.mjs'

const require = createRequire(import.meta.url)
const bundlePath = join(pluginRoot, 'lib', 'client.js')

/**
 * 造一个只够样式注入用的 document：`createElement` / `head.appendChild` / 去重用的 `querySelector`。
 * @returns `{ tags, createElement, head, querySelector }` 替身。
 */
function createDocumentStub() {
  /** 已注入的 `<style>`；`remove()` 会把它摘掉。 */
  const tags = []
  return {
    tags,
    createElement(tagName) {
      const element = {
        tagName,
        dataset: {},
        textContent: '',
        remove() {
          const at = tags.indexOf(element)
          if (at >= 0) tags.splice(at, 1)
        },
      }
      return element
    },
    head: {
      appendChild(element) {
        tags.push(element)
      },
    },
    querySelector(selector) {
      // 构建产物只用这一种选择器做去重：style[data-plugin-css="<包名>/<文件>.module.css"]
      const matched = /^style\[data-plugin-css="(.*)"\]$/.exec(selector)
      if (matched === null) return null
      return tags.find((element) => element.dataset.pluginCss === matched[1]) ?? null
    },
  }
}

/**
 * 造一个语言服务替身：字典注册、按当前语言走回退链、快照订阅。
 * @returns 替身服务与可以中途改语言的把手。
 */
function createLocaleStub() {
  const state = { active: 'zh', revision: 1 }
  const dictionaries = new Map()
  const listeners = new Set()
  const service = {
    register(ns, tag, dict) {
      const namespaced = dictionaries.get(ns) ?? {}
      namespaced[tag] = dict
      dictionaries.set(ns, namespaced)
      return () => {}
    },
    bind(ns) {
      return (key) => {
        const namespaced = dictionaries.get(ns) ?? {}
        const chain = state.active === 'zh' ? ['zh', 'en'] : ['en', 'zh']
        for (const tag of chain) {
          const dict = namespaced[tag]
          if (dict !== undefined && Object.prototype.hasOwnProperty.call(dict, key)) return dict[key]
        }
        return key
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot() {
      return {
        active: state.active,
        locales: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }],
        revision: state.revision,
      }
    },
  }

  /** 切换当前语言并通知订阅者，模拟宿主 `locale/change`。 */
  const switchTo = (id) => {
    state.active = id
    state.revision += 1
    for (const listener of listeners) listener()
  }

  return { service, dictionaries, switchTo }
}

/**
 * 加载构建产物：先摆好 `window.__ModuleLoader__` 与 `document`，再执行工厂。
 * @returns 工厂返回的模块导出（`inject` / `apply`）与被请求过的模块 id。
 */
function loadClientBundle() {
  const documentStub = createDocumentStub()
  const loaded = []
  let entry = null

  globalThis.window = { __ModuleLoader__: { load(value) { entry = value } } }
  globalThis.document = documentStub
  try {
    runInThisContext(readFileSync(bundlePath, 'utf8'), { filename: bundlePath })
    if (entry === null) throw new Error('client bundle 没有调用 __ModuleLoader__.load')
    if (entry.id !== 'dsh-proxy-routing') throw new Error(`client bundle id 是 ${String(entry.id)}，应为 dsh-proxy-routing`)
    const exports = entry.factory((id) => {
      loaded.push(id)
      if (id === 'react') return require('react')
      if (id === 'react/jsx-runtime') return require('react/jsx-runtime')
      throw new Error(`client bundle 请求了预期之外的模块：${id}`)
    })
    return { exports, documentStub, loaded }
  } finally {
    delete globalThis.window
    delete globalThis.document
  }
}

/**
 * 跑完整个装配测试。
 */
function main() {
  const { exports, documentStub, loaded } = loadClientBundle()

  checkEqual(
    [...new Set(loaded)].sort(),
    ['react', 'react/jsx-runtime'],
    '浏览器半部只请求 react 与 react/jsx-runtime',
  )
  checkEqual(exports.inject, ['slots', 'locale'], '声明依赖 slots 与 locale')

  const { service, dictionaries, switchTo } = createLocaleStub()
  /** 槽位注册记录，按调用顺序。 */
  const registrations = []
  /** `ctx.effect` 记录下来的清理函数。 */
  const effects = []
  const ctx = {
    locale: service,
    slots: {
      inject: (name, callback) => callback(),
      register: (metadata, component) => {
        registrations.push({ metadata, component })
        return () => {}
      },
    },
    effect: (setup, label) => {
      effects.push({ label, dispose: setup() })
      return () => {}
    },
  }

  exports.apply(ctx)

  checkEqual(
    registrations.map((entry) => entry.metadata.name),
    ['sidebar.panellist', 'main', 'conversation.session.panel.section'],
    '注册侧栏入口、主面板与会话面板的网速分区三个槽位',
  )
  const [sidebar, main] = registrations
  const speed = registrations[2]
  checkEqual(sidebar.metadata.id, 'proxy', '侧栏 id 与主面板 key 都是 proxy（宿主按 id 选面板）')
  checkEqual(main.metadata.key, 'proxy', '主面板 key 是 proxy')
  checkEqual(speed.metadata.id, 'proxy-speed', '网速分区的 id 是 proxy-speed')
  checkEqual(speed.metadata.order, 320, '网速分区排在按会话展开的分区之后')
  check(typeof speed.metadata.label === 'function', '分区标题是 thunk，切语言时会被重新读取')
  checkEqual(sidebar.metadata.order, 30, '侧栏顺序沿用 30，排在内置入口之后')
  check(typeof sidebar.metadata.label === 'function', '侧栏标签是 thunk，切语言时会被重新读取')
  checkEqual(sidebar.metadata.label(), '代理分流', '侧栏标签走中文词条')

  switchTo('en')
  checkEqual(sidebar.metadata.label(), 'Proxy routing', '切到英文后侧栏标签跟着变')
  checkEqual(speed.metadata.label(), 'Traffic', '切到英文后分区标题跟着变')
  switchTo('zh')
  checkEqual(speed.metadata.label(), '流量', '分区标题走中文词条')

  const dicts = dictionaries.get('proxy.panel')
  check(dicts !== undefined, '字典注册在 proxy.panel 命名空间下')
  checkEqual(
    Object.keys(dicts.zh).sort(),
    Object.keys(dicts.en).sort(),
    '中英词条键集合一致',
  )
  check(Object.keys(dicts.zh).length >= 66, '词条数量覆盖五个页签与状态条')
  checkEqual(dicts.zh['tab.traffic'], '连接', '新增「连接」页签的中文词条')
  checkEqual(dicts.en['tab.traffic'], 'Connections', '新增「连接」页签的英文词条')
  checkEqual(dicts.zh['tab.usage'], '流量统计', '新增「流量统计」页签的中文词条')
  checkEqual(dicts.en['tab.usage'], 'Usage', '新增「流量统计」页签的英文词条')
  checkEqual(dicts.zh['usage.summary'], '近 {days} 天：上行 {up} · 下行 {down}', '流量汇总文案带占位符')
  checkEqual(effects.length, 5, 'apply 只留五个 effect：两套字典 + 三个槽位（样式由构建产物自注入）')

  const newKeys = [
    'rules.invalid',
    'rules.invalid.oldExit',
    'rules.invalid.select',
    'nodes.importReplace',
    'nodes.replaceNotice',
    'nodes.subscriptionSummary',
  ]
  for (const key of newKeys) {
    check(Object.prototype.hasOwnProperty.call(dicts.zh, key) && dicts.zh[key] !== '', `中文词条存在：${key}`)
    check(Object.prototype.hasOwnProperty.call(dicts.en, key) && dicts.en[key] !== '', `英文词条存在：${key}`)
  }
  checkEqual(dicts.zh['rules.invalid'], '失效', '失效徽标的中文词条')
  checkEqual(dicts.en['rules.invalid'], 'Unavailable', '失效徽标的英文词条')
  checkEqual(dicts.zh['rules.invalid.select'], '选择可用出口', '失效规则修复选择器的中文词条')
  checkEqual(dicts.en['rules.invalid.select'], 'Choose a usable exit', '失效规则修复选择器的英文词条')
  checkEqual(dicts.zh['nodes.importReplace'], '导入并替换', '替换导入按钮的中文词条')
  checkEqual(dicts.en['nodes.importReplace'], 'Import and replace', '替换导入按钮的英文词条')
  check(
    dicts.zh['rules.invalid.oldExit'].includes('{exit}') && dicts.en['rules.invalid.oldExit'].includes('{exit}'),
    '失效原出口文案在两种语言里都保留 {exit} 占位符',
  )
  check(
    dicts.zh['nodes.subscriptionSummary'].includes('{name}')
      && dicts.zh['nodes.subscriptionSummary'].includes('{count}')
      && dicts.en['nodes.subscriptionSummary'].includes('{name}')
      && dicts.en['nodes.subscriptionSummary'].includes('{count}'),
    '当前订阅摘要文案在两种语言里都保留 {name} / {count} 占位符',
  )
  checkEqual(dicts.zh['nodes.subscriptions'], '当前订阅', '订阅摘要标题改成当前订阅')
  checkEqual(dicts.en['nodes.subscriptions'], 'Current subscription', 'Current subscription 英文词条')

  const bundleText = readFileSync(bundlePath, 'utf8')
  check(
    bundleText.includes('data-invalid')
      && bundleText.includes('data-invalid=true')
      && bundleText.includes('invalidBadge'),
    '构建产物包含失效行标记、样式与徽标类名',
  )
  check(
    bundleText.includes('选择可用出口')
      && bundleText.includes('rules.invalid.select')
      && bundleText.includes('rules.invalid.oldExit'),
    '构建产物包含失效规则修复选择器及其文案键',
  )
  check(
    bundleText.includes('导入并替换')
      && bundleText.includes('nodes.importReplace')
      && bundleText.includes('nodes.replaceNotice'),
    '构建产物包含替换导入按钮与破坏性提示',
  )
  const importBlock = bundleText.slice(
    bundleText.indexOf('importSubscription:'),
    bundleText.indexOf('testLatency:'),
  )
  check(
    importBlock.includes('result.subscription !== void 0')
      && importBlock.includes('dirtyRef.current = false')
      && importBlock.includes('api("/state")')
      && importBlock.includes('rules: next.routing.rules'),
    '构建产物包含导入成功后重置草稿、dirty 与诊断并重新拉取 /state',
  )
  const repairStart = bundleText.indexOf('const repair =')
  const repairBlock = repairStart === -1
    ? ''
    : bundleText.slice(repairStart, bundleText.indexOf('const remove =', repairStart))
  check(
    repairBlock.includes('out,')
      && repairBlock.includes('invalid: false')
      && !repairBlock.includes('enabled'),
    '构建产物包含修复失效时只改 out 并显式 invalid:false、不改 enabled',
  )

  checkEqual(documentStub.tags.length, 2, '两份 CSS Modules 各自注入一条 <style>')
  for (const tag of documentStub.tags) {
    const css = tag.textContent
    checkEqual(tag.dataset.plugin, 'dsh-proxy-routing', `<style> 归属 dsh-proxy-routing：${String(tag.dataset.pluginCss)}`)
    check(tag.dataset.pluginCss.endsWith('.module.css'), '注入来源是 .module.css 虚拟模块')
    check(css.includes('--dsw-alias-'), '样式只消费 --dsw-alias-* 令牌')
    check(!/(^|[}\s])\.proxy-/.test(css), '样式里没有遗留的全局 .proxy-* 类名')
    check(/\.[A-Za-z0-9_-]+_(?:panel|button)\{/.test(css), '类名已换成构建哈希')
  }

  const cssText = documentStub.tags.map((tag) => tag.textContent).join('')
  check(cssText.includes('data-verdict'), '连接页签的徽标样式进了 bundle')

  const markup = renderToStaticMarkup(createElement(main.component))
  check(markup.includes('加载中…'), '首帧渲染出加载占位')
  const panelClass = /\.([A-Za-z0-9_-]+_panel)\{/.exec(documentStub.tags.map((tag) => tag.textContent).join(''))
  check(panelClass !== null, '样式表里有面板根元素的哈希类名')
  if (panelClass !== null) {
    check(markup.includes(panelClass[1]), '首帧的根元素用上了样式表里的类名')
  }

  // 「流量」一栏：宿主半部的 `/state` 在服务端渲染时拿不到（没有 fetch），
  // 所以首帧是四行 `—`。这里只验结构：四行的先后顺序与数值落在 trailing。
  const speedMarkup = renderToStaticMarkup(createElement(speed.component))
  const speedRows = ['data-proxy-speed-up', 'data-proxy-speed-down', 'data-proxy-usage-up', 'data-proxy-usage-down']
  const positions = speedRows.map((mark) => speedMarkup.indexOf(mark))
  check(positions.every((position) => position >= 0), '流量一栏有上行速率 / 下行速率 / 今日上行 / 今日下行四行')
  check(
    positions.every((position, index) => index === 0 || positions[index - 1] < position),
    '四行顺序：上行速率 → 下行速率 → 今日上行 → 今日下行',
  )
  check(speedMarkup.includes('data-row-part="trailing"'), '速率放在行尾（trailing）')
  checkEqual(
    (speedMarkup.match(/data-session-panel-row/g) ?? []).length,
    4,
    '没有读数时不额外占行（原因行只在客户端拿到状态后出现）',
  )

  finish('浏览器半部装配')
}

if (!existsSync(bundlePath)) {
  check(false, 'lib/client.js 存在（先跑 `pnpm build`）')
  finish('浏览器半部装配')
} else {
  main()
}
