/**
 * 产物装配测试：把 lib/client.js 当成浏览器独立 bundle 载入，验证模块 id、inject、
 * 词条注册、标签类型定义、页面插槽注册、预览可用性与普通预览切换调用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { CODE_FILE_PATTERNS } from '../../../src/shared/languages.ts'

const bundlePath = fileURLToPath(new URL('../../../lib/client.js', import.meta.url))
const missingBundle = !existsSync(bundlePath)

const noop = () => {}
const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('react.fragment'),
  useRef: (value) => ({ current: value }),
  useState: (value) => [value, noop],
  useEffect: noop,
  useLayoutEffect: noop,
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useSyncExternalStore: () => undefined,
  useImperativeHandle: noop,
  useId: () => 'test-id',
  forwardRef: (fn) => fn,
  memo: (fn) => fn,
}
const jsxStub = {
  Fragment: ReactStub.Fragment,
  jsx: (type, props) => ({ type, props }),
  jsxs: (type, props) => ({ type, props }),
  jsxDEV: (type, props) => ({ type, props }),
}

function loadPlugin() {
  let registration = null
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (value) => { registration = value } } }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(bundlePath, 'utf8'))
    if (registration === null) throw new Error('bundle did not call __ModuleLoader__.load')
    return registration
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
}

function createContext() {
  const calls = { locale: [], effects: [], tabTypes: [], injectedSlots: [], registers: [], openResourceIn: [] }
  const kinds = new Map()
  const ctx = {
    effect(callback, label) {
      const cleanup = callback()
      calls.effects.push({ label, cleanup })
      return cleanup
    },
    locale: {
      register(...args) {
        calls.locale.push(args)
        return () => { calls.localeDisposed = true }
      },
      bind: () => (key) => key,
    },
    sidebarRightTabs: {
      register(definition) {
        calls.tabTypes.push(definition)
        kinds.set(definition.kind, definition)
        return () => { kinds.delete(definition.kind) }
      },
      get: (kind) => kinds.get(kind),
      subscribe: () => () => {},
    },
    sidebarRight: {
      openResourceIn(...args) { calls.openResourceIn.push(args) },
    },
    slots: {
      inject(name, callback) {
        calls.injectedSlots.push(name)
        return callback()
      },
      register(options, component) {
        calls.registers.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, calls, kinds }
}

test('built client bundle registers tab type, locale and body slot', { skip: missingBundle ? 'lib/client.js not built' : false }, () => {
  const registration = loadPlugin()
  assert.equal(registration.id, 'dsh-code-intel')
  const plugin = registration.factory((id) => {
    if (id === 'react') return ReactStub
    if (id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime') return jsxStub
    if (id === 'react-dom') return { createPortal: (node) => node, flushSync: (fn) => fn() }
    throw new Error(`unexpected runtime require: ${id}`)
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'])
  assert.equal(typeof plugin.apply, 'function')

  const { ctx, calls, kinds } = createContext()
  plugin.apply(ctx)

  // Locale: NS codeIntel with complete en/zh dictionaries.
  assert.equal(calls.locale.length, 1)
  const [namespace, dicts] = calls.locale[0]
  assert.equal(namespace, 'codeIntel')
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(dicts.en).sort(), Object.keys(dicts.zh).sort())

  // Tab type: id/kind, patterns, extension priority, canOpen and decoded basename title.
  assert.equal(calls.tabTypes.length, 1)
  const definition = calls.tabTypes[0]
  assert.equal(definition.id, 'dsh-code-intel')
  assert.equal(definition.kind, 'dsh-code-intel')
  assert.equal(definition.priority, 'extension')
  assert.deepEqual(definition.patterns, CODE_FILE_PATTERNS)
  assert.equal(definition.canOpen('dsh-resource://file/session/s1/src/main.ts'), true)
  assert.equal(definition.canOpen('dsh-resource://file/session/s1/App.tsx'), true)
  assert.equal(definition.canOpen('dsh-resource://file/session/s1/main.go'), true)
  assert.equal(definition.canOpen('dsh-resource://file/session/s1/README.md'), false)
  assert.equal(definition.canOpen('dsh-resource://file/absolute/tmp/main.ts'), false)
  assert.equal(definition.canOpen('not-an-address'), false)
  assert.equal(definition.title('dsh-resource://file/session/s1/src/My%20File%23.ts'), 'My File#.ts')

  // Body slot keyed by the definition id, with namespace and session-scoped inject face.
  assert.deepEqual(calls.injectedSlots, ['sidebar.right.pane.tab'])
  assert.equal(calls.registers.length, 1)
  const { options, component } = calls.registers[0]
  assert.equal(options.name, 'sidebar.right.pane.tab')
  assert.equal(options.key, 'dsh-code-intel')
  assert.equal(options.locale, 'codeIntel')
  assert.equal(typeof component, 'function')
  assert.equal(typeof options.inject, 'function')

  // Injected face: page manager, preview availability and standard-preview switch.
  const face = options.inject('session-1')
  assert.equal(face.manager.getSnapshot().connection.phase, 'idle')
  assert.equal(face.previewAvailability.getSnapshot(), false)
  assert.equal(face.openStandardPreview('dsh-resource://file/session/s1/src/main.ts', 'tab-1'), false)
  assert.equal(calls.openResourceIn.length, 0)
  kinds.set('text', { id: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview', kind: 'text' })
  assert.equal(face.previewAvailability.getSnapshot(), true)
  assert.equal(face.openStandardPreview('dsh-resource://file/session/s1/src/main.ts', 'tab-1'), true)
  assert.deepEqual(calls.openResourceIn, [
    ['session-1', 'dsh-resource://file/session/s1/src/main.ts', { kind: 'text', replaceTab: 'tab-1' }],
  ])

  // Plugin unload cleanups run without throwing.
  for (const effect of [...calls.effects].reverse()) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
  assert.equal(calls.localeDisposed, true)
})

test('shell CSS keeps only DSH tokens and the files navigator fill contract', () => {
  const cssPath = fileURLToPath(new URL('../../../src/client/shell/CodeIntel.module.css', import.meta.url))
  const css = readFileSync(cssPath, 'utf8')
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/u)
  assert.match(css, /\.content:has\(> \[data-slot-factory='sidebar\.files\.navigator'\] > \[data-files-navigator-mode='fill'\]\)/u)
  assert.match(css, /@media \(width < 768px\)/u)
  assert.match(css, /prefers-reduced-motion/u)
  assert.match(css, /@media \(pointer: coarse\)/u)
  assert.match(css, /@container \(max-width: 320px\)/u)
})
