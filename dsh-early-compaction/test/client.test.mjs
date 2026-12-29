/**
 * 设置页纯逻辑（src/settings-model.ts）与客户端文案的测试；若 `lib/client.js` 已构建，
 * 追加模块加载冒烟测试（模拟 `window.__ModuleLoader__.load`，不依赖真实浏览器）。
 *
 * 运行：`node test/client.test.mjs`（或 pnpm test 跑全部）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { NS, en, translateZh, zh } from '../src/client-locales.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_HEADROOM_TOKENS,
  DEFAULT_THRESHOLD_RATIO,
  MAX_PERCENT,
  MIN_PERCENT,
  estimateThresholdTokens,
  formatPercent,
  formatTokens,
  parsePercentInput,
  percentToThresholdRatio,
  resolveThresholdRatio,
  roundPercent,
  samePercent,
  thresholdRatioToPercent,
  validatePercent,
} from '../src/settings-model.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

test('常量与官方默认值一致', () => {
  assert.equal(DEFAULT_THRESHOLD_RATIO, 0.5)
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1_000_000)
  assert.equal(DEFAULT_HEADROOM_TOKENS, 32_768)
  assert.equal(MIN_PERCENT, 1)
  assert.equal(MAX_PERCENT, 90)
  assert.equal(NS, 'dsh-early-compaction')
})

test('thresholdRatio ↔ 百分比换算：0.5↔50、0.555↔55.5，并抹掉浮点噪声', () => {
  assert.equal(thresholdRatioToPercent(0.5), 50)
  assert.equal(thresholdRatioToPercent(0.555), 55.5)
  assert.equal(thresholdRatioToPercent(0.55), 55)
  assert.equal(thresholdRatioToPercent(0.3), 30)
  assert.equal(thresholdRatioToPercent(0.9), 90)
  assert.equal(thresholdRatioToPercent(0.07), 7)
  // 换算本身保持纯数学语义；配置层仍可到 1.0，UI 范围由 MIN_PERCENT / MAX_PERCENT 限制在 1–90。
  assert.equal(thresholdRatioToPercent(1), 100)
  assert.equal(thresholdRatioToPercent(0.01), 1)

  assert.equal(percentToThresholdRatio(50), 0.5)
  assert.equal(percentToThresholdRatio(55.5), 0.555)
  assert.equal(percentToThresholdRatio(55), 0.55)
  assert.equal(percentToThresholdRatio(30), 0.3)
  assert.equal(percentToThresholdRatio(50.7), 0.507)
  assert.equal(percentToThresholdRatio(90), 0.9)
  assert.equal(percentToThresholdRatio(1), 0.01)
  assert.equal(percentToThresholdRatio(100), 1)
})

test('百分比换算往返：UI 范围 1.0–90.0 的 0.1 步进全部精确回到原值', () => {
  for (let tenths = 10; tenths <= 900; tenths += 1) {
    const percent = tenths / 10
    const ratio = percentToThresholdRatio(percent)
    assert.ok(Number.isFinite(ratio) && ratio >= 0.01 && ratio <= 0.9, `ratio ${ratio} 在 [0.01,0.9]`)
    assert.equal(thresholdRatioToPercent(ratio), percent, `${percent}% 往返`)
  }
})

test('非有限输入换算返回 NaN，不抛异常', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.ok(Number.isNaN(thresholdRatioToPercent(bad)))
    assert.ok(Number.isNaN(percentToThresholdRatio(bad)))
    assert.equal(formatPercent(bad), String(bad))
    assert.equal(validatePercent(bad), 'not-finite')
  }
})

test('validatePercent：有限且在 1–90 之间才合法', () => {
  assert.equal(validatePercent(1), null)
  assert.equal(validatePercent(50), null)
  assert.equal(validatePercent(55.5), null)
  assert.equal(validatePercent(89.9), null)
  assert.equal(validatePercent(90), null)
  assert.equal(validatePercent(90.1), 'range')
  assert.equal(validatePercent(91), 'range')
  assert.equal(validatePercent(100), 'range')
  assert.equal(validatePercent(0.99), 'range')
  assert.equal(validatePercent(0), 'range')
  assert.equal(validatePercent(-5), 'range')
  assert.equal(validatePercent(Number.NaN), 'not-finite')
  assert.equal(validatePercent(Number.POSITIVE_INFINITY), 'not-finite')
  assert.equal(validatePercent(Number.NEGATIVE_INFINITY), 'not-finite')
})

test('parsePercentInput：空 / 非数字 / 非有限 / 越界各有明确错误码', () => {
  assert.deepEqual(parsePercentInput(''), { ok: false, error: 'empty' })
  assert.deepEqual(parsePercentInput('   '), { ok: false, error: 'empty' })
  assert.deepEqual(parsePercentInput('abc'), { ok: false, error: 'not-a-number' })
  assert.deepEqual(parsePercentInput('50,5'), { ok: false, error: 'not-a-number' })
  assert.deepEqual(parsePercentInput('Infinity'), { ok: false, error: 'not-finite' })
  assert.deepEqual(parsePercentInput('0'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('90.1'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('91'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('100'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('100.1'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('-1'), { ok: false, error: 'range' })
  assert.deepEqual(parsePercentInput('50'), { ok: true, percent: 50 })
  assert.deepEqual(parsePercentInput(' 55.5 '), { ok: true, percent: 55.5 })
  assert.deepEqual(parsePercentInput('1'), { ok: true, percent: 1 })
  assert.deepEqual(parsePercentInput('90'), { ok: true, percent: 90 })
  assert.deepEqual(parsePercentInput('9e1'), { ok: true, percent: 90 })
  assert.deepEqual(parsePercentInput('1e2'), { ok: false, error: 'range' })
})

test('roundPercent / formatPercent：最多 1 位小数且整数不带 .0', () => {
  assert.equal(roundPercent(50), 50)
  assert.equal(roundPercent(50.55), 50.6)
  assert.equal(roundPercent(50.65), 50.7)
  assert.equal(roundPercent(50.05), 50.1)
  assert.equal(roundPercent(99.95), 100)
  assert.equal(formatPercent(50), '50')
  assert.equal(formatPercent(55.5), '55.5')
  assert.equal(formatPercent(33.3333), '33.3')
  assert.equal(formatPercent(50.55), '50.6')
})

test('samePercent：按界面 0.1 精度判断是否未改动', () => {
  assert.equal(samePercent(50, 50), true)
  assert.equal(samePercent(55.5, 55.5), true)
  assert.equal(samePercent(50.04, 50), true)
  assert.equal(samePercent(50.05, 50), false)
  assert.equal(samePercent(50, 55.5), false)
})

test('estimateThresholdTokens：默认 50%→500,000、55%→550,000', () => {
  assert.equal(estimateThresholdTokens(0.5), 500_000)
  assert.equal(estimateThresholdTokens(0.55), 550_000)
  assert.equal(estimateThresholdTokens(0.9), 900_000)
  assert.equal(estimateThresholdTokens(0.3), 300_000)
  assert.equal(estimateThresholdTokens(0.555), 555_000)
})

test('estimateThresholdTokens：窗口与 headroom 上限复现原生公式', () => {
  assert.equal(estimateThresholdTokens(1), 1_000_000 - 32_768)
  assert.equal(estimateThresholdTokens(0.99), 1_000_000 - 32_768)
  assert.equal(estimateThresholdTokens(0.95), 950_000)
  assert.equal(estimateThresholdTokens(0.5, 200_000), 100_000)
  assert.equal(estimateThresholdTokens(0.9, 200_000), 200_000 - 32_768)
  assert.equal(estimateThresholdTokens(0.5, 200_000, 120_000), 80_000)
  assert.equal(estimateThresholdTokens(1, 100_000, 32_768), 67_232)
  assert.equal(estimateThresholdTokens(0.9, 1_000_000, 0), 900_000)
  assert.equal(estimateThresholdTokens(0.5, 100_000, 50_000), 50_000)

  // 与官方 compaction-basic 的公式逐项一致。
  for (const [ratio, window, headroom] of [
    [0.5, 1_000_000, 32_768],
    [0.55, 1_000_000, 32_768],
    [0.73, 128_000, 16_384],
    [0.9, 64_000, 32_768],
    [0.12, 2_000_000, 32_768],
  ]) {
    assert.equal(
      estimateThresholdTokens(ratio, window, headroom),
      Math.floor(Math.min(window * ratio, window - headroom)),
      `${ratio} / ${window} / ${headroom}`,
    )
  }
})

test('formatTokens：紧凑展示 500K、550K、967.2K、1M', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1_000), '1K')
  assert.equal(formatTokens(32_768), '32.8K')
  assert.equal(formatTokens(500_000), '500K')
  assert.equal(formatTokens(550_000), '550K')
  assert.equal(formatTokens(967_232), '967.2K')
  assert.equal(formatTokens(1_000_000), '1M')
  assert.equal(formatTokens(1_500_000), '1.5M')
  assert.equal(formatTokens(1_234_567), '1.23M')
})

test('resolveThresholdRatio：从 snapshot.value 安全取值', () => {
  assert.equal(resolveThresholdRatio({ thresholdRatio: 0.5 }), 0.5)
  assert.equal(resolveThresholdRatio({ thresholdRatio: 0.555 }), 0.555)
  assert.equal(resolveThresholdRatio({ thresholdRatio: 0 }), 0)
  assert.equal(resolveThresholdRatio({ thresholdRatio: 1 }), 1)
  assert.equal(resolveThresholdRatio({}), undefined)
  assert.equal(resolveThresholdRatio(null), undefined)
  assert.equal(resolveThresholdRatio(undefined), undefined)
  assert.equal(resolveThresholdRatio(0.5), undefined)
  assert.equal(resolveThresholdRatio({ thresholdRatio: '0.5' }), undefined)
  assert.equal(resolveThresholdRatio({ thresholdRatio: Number.NaN }), undefined)
  assert.equal(resolveThresholdRatio({ thresholdRatio: Number.POSITIVE_INFINITY }), undefined)
  assert.equal(resolveThresholdRatio({ thresholdRatio: 1.01 }), undefined)
  assert.equal(resolveThresholdRatio({ thresholdRatio: -0.01 }), undefined)
})

test('locale 文案：中英键集合一致，包含必需键与动态占位符', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  for (const key of [
    'title', 'description', 'inputLabel', 'apply', 'saving', 'saved',
    'errorSave', 'errorRange', 'errorUnavailable', 'readOnly',
  ]) {
    assert.equal(typeof zh[key], 'string', `zh.${key}`)
    assert.ok(zh[key].length > 0, `zh.${key} 非空`)
    assert.equal(typeof en[key], 'string', `en.${key}`)
    assert.ok(en[key].length > 0, `en.${key} 非空`)
  }
  // 草稿预览行已移除，不再提供 preview 键。
  assert.equal('preview' in zh, false)
  assert.equal('preview' in en, false)
  assert.equal(zh.title, '提前自动压缩')
  assert.equal(en.title, 'Earlier auto-compaction')
  assert.equal(
    zh.description,
    '目标 {percent}%，{window} 窗口约 {tokens} tokens 触发；只下调、不上调',
  )
  assert.equal(
    en.description,
    'Target {percent}%: about {tokens} tokens in a {window} window; only lowers, never raises',
  )
  assert.equal(zh.description.endsWith('。'), false)
  assert.equal(en.description.endsWith('.'), false)
  assert.match(zh.description, /\{percent\}/)
  assert.match(zh.description, /\{tokens\}/)
  assert.match(zh.description, /\{window\}/)
  assert.match(zh.description, /只下调/)
  assert.match(zh.description, /不上调/)
  assert.match(en.description, /\{percent\}/)
  assert.match(en.description, /\{tokens\}/)
  assert.match(en.description, /\{window\}/)
  assert.match(en.description, /only lowers/)
  assert.match(en.description, /never raises/)
  assert.match(zh.errorRange, /1%.*90%/)
  assert.match(en.errorRange, /1%.*90%/)
  assert.match(zh.errorNumber, /1.*90/)
  assert.match(en.errorNumber, /1.*90/)
})

test('translateZh：占位符替换，未知键原样返回', () => {
  const text = translateZh('description', { percent: '50', tokens: '500K', window: '1M' })
  assert.equal(text, '目标 50%，1M 窗口约 500K tokens 触发；只下调、不上调')
  assert.doesNotMatch(text, /\{\w+\}/)
  assert.equal(translateZh('title'), '提前自动压缩')
  assert.equal(translateZh('missing.key'), 'missing.key')
})

test('lib/client.js 冒烟（存在则必须通过）：经 __ModuleLoader__ 加载并校验导出与注册', () => {
  const bundlePath = join(root, 'lib', 'client.js')
  if (!existsSync(bundlePath)) {
    console.log('  （lib/client.js 尚未构建，跳过产物冒烟测试）')
    return
  }
  const source = readFileSync(bundlePath, 'utf8')

  const reactStub = new Proxy({}, { get: () => () => undefined })
  const runtimeStub = { jsx: () => undefined, jsxs: () => undefined, Fragment: Symbol('Fragment') }
  const fakeRequire = (id) => {
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return runtimeStub
    throw new Error(`客户端产物冒烟测试遇到未桩化的运行时依赖：${id}`)
  }

  // 模拟浏览器外壳的模块加载器：捕获 load({ id, factory }) 记录并执行工厂。
  let loaded
  const appendedStyles = []
  const fakeWindow = {
    __ModuleLoader__: {
      load(record) {
        loaded = record
      },
    },
  }
  const fakeDocument = {
    querySelector() {
      return null
    },
    createElement(tag) {
      return { tag, dataset: {}, textContent: '' }
    },
    head: {
      appendChild(node) {
        appendedStyles.push(node)
      },
    },
  }
  new Function('window', 'document', source)(fakeWindow, fakeDocument)

  assert.equal(loaded?.id, 'dsh-early-compaction', '模块加载器登记的 id')
  assert.equal(typeof loaded?.factory, 'function', 'factory 是函数')
  const mod = loaded.factory(fakeRequire)
  assert.equal(mod.name, 'dsh-early-compaction')
  assert.deepEqual(mod.inject, ['slots', 'locale', 'configForms'])
  assert.equal(typeof mod.apply, 'function')
  assert.equal(appendedStyles.length, 1, 'CSS Module 通过 data-plugin-css 注入一张样式表')
  assert.equal(appendedStyles[0].dataset.plugin, 'dsh-early-compaction')

  // 无 window / document 的模块（首行加载器换成全局桥接后在无 window 的全局执行）：
  // apply 必须直接返回，不触碰任何 ctx 服务。
  let globalLoaded
  globalThis.__dshEarlyCompactionSmokeLoader = {
    load(record) {
      globalLoaded = record
    },
  }
  try {
    const bridged = source.replace('window.__ModuleLoader__.load(', 'globalThis.__dshEarlyCompactionSmokeLoader.load(')
    assert.notEqual(bridged, source, '产物首行应为 window.__ModuleLoader__.load 调用')
    new Function(bridged)()
  } finally {
    delete globalThis.__dshEarlyCompactionSmokeLoader
  }
  const modNoBrowser = globalLoaded.factory(fakeRequire)
  const untouched = new Proxy({}, {
    get() {
      throw new Error('非浏览器环境不应访问 ctx')
    },
  })
  assert.doesNotThrow(() => { modNoBrowser.apply(untouched) })

  // 注册接线：字典、configForms.get('dsh-early-compaction')、whileServed + slots 注册选项。
  const calls = { localeRegister: [], formsGet: [], whileServed: [], slotInject: [], slotRegister: [], effects: [] }
  const form = { getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {} }
  const disposers = []
  const ctx = {
    effect(factory, label) {
      const dispose = factory()
      calls.effects.push({ label, dispose })
      return dispose
    },
    locale: {
      register(ns, dicts) {
        calls.localeRegister.push({ ns, dicts })
        return () => {}
      },
    },
    configForms: {
      get(entryId) {
        calls.formsGet.push(entryId)
        return form
      },
      whileServed(namespaces, register) {
        calls.whileServed.push(namespaces)
        const dispose = register(new Set(namespaces))
        return () => {
          disposers.push('whileServed')
          dispose()
        }
      },
    },
    slots: {
      inject(slot, callback) {
        calls.slotInject.push(slot)
        const dispose = callback()
        return () => {
          disposers.push('slots.inject')
          dispose?.()
        }
      },
      register(options, component) {
        calls.slotRegister.push({ options, component })
        return () => {
          disposers.push('slots.register')
        }
      },
    },
  }
  mod.apply(ctx)

  assert.equal(calls.localeRegister.length, 1)
  assert.equal(calls.localeRegister[0].ns, 'dsh-early-compaction')
  assert.equal(calls.localeRegister[0].dicts.zh.title, '提前自动压缩')
  assert.equal(calls.localeRegister[0].dicts.en.title, 'Earlier auto-compaction')
  assert.deepEqual(calls.formsGet, ['dsh-early-compaction'])
  assert.deepEqual(calls.whileServed, [['dsh-early-compaction']])
  assert.deepEqual(calls.slotInject, ['settings.general.group.display.item'])
  assert.equal(calls.slotRegister.length, 1)
  const { options, component } = calls.slotRegister[0]
  assert.equal(options.name, 'settings.general.group.display.item')
  assert.equal(options.id, 'early-compaction')
  assert.equal(options.order, -10, '排在会话偏好第一项（permission order=0）')
  assert.equal(options.locale, 'dsh-early-compaction')
  assert.equal(typeof component, 'function')
  assert.equal(typeof options.inject, 'function')
  assert.deepEqual(options.inject(), { form })

  // 所有 effect 的清理都会撤回注册。
  for (const effect of calls.effects) effect.dispose?.()
  assert.ok(disposers.includes('slots.register'))
  assert.ok(disposers.includes('slots.inject'))
  assert.ok(disposers.includes('whileServed'))
})
