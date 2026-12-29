/**
 * 装配：把 `src/client.ts` 装进假 Cordis 上下文后 —— 固定行注册、浮层与设置页挂进各自槽位、
 * 候选来自设置文档与 Host 模型目录、`primary+alt+U`（macOS `⌘⌥U`，其余平台 `Ctrl+Alt+U`）
 * 打开并消费这次按键、`Enter` 走
 * `session.selectModel`、失败留在浮层里、终端 `.xterm` 内的捕获、设置页增删写回
 * `models` 字段，以及服务缺席 / 晚到时的降级。
 *
 * 浮层与设置页用真的 React（react-dom/server）渲染成 HTML 再断言。
 *
 * 运行：`node test/install.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  captureWarnings,
  catalogOf,
  check,
  checkTrue,
  deferred,
  fakeConfigForm,
  fakeConfigForms,
  fakeCtx,
  fakeLayout,
  fakeRemote,
  fakeSessions,
  fakeShortcuts,
  fakeSlots,
  finish,
  fixedKeydown,
  fixedMacKeydown,
  installDom,
  loadClientBundle,
  renderSlotEntry,
  tick,
} from './helpers.mjs'

const { apply, inject, name, PALETTE_ROOT_ATTR, SETTINGS_ROOT_ATTR, MODEL_VIEW } = loadClientBundle()
const { installPaletteKeys, MODEL_SWITCH_ID } = await import('../src/palette.ts')

/** 默认的两个候选：一个在目录里，一个带推理强度。 */
const DEFAULT_CHOICES = [
  { provider: 'deepseek', model: 'deepseek-chat' },
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
]

/** 默认目录：两个提供方、三个模型。 */
const DEFAULT_CATALOG = catalogOf([
  { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
  { provider: 'deepseek', model: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  { provider: 'opencode-go', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
])

/** 左侧栏入口：与真实 profile 的 `sidebar.panellist` 注册顺序一致（两个名字用 thunk 现算）。 */
const PANEL_ENTRIES = [
  { options: { id: 'plugins', order: 0, label: '插件' } },
  { options: { id: 'schedules', order: 10, label: () => '自动化任务' } },
  { options: { id: 'forge-review', order: 20, label: '代码评审' } },
  { options: { id: 'proxy', order: 30, label: '分流路由' } },
  { options: { id: 'reverse-proxy', order: 40, label: '反向代理' } },
]

/** 上面五个入口的面板 id（也是 `main` 槽的 key）。 */
const PANEL_IDS = PANEL_ENTRIES.map((entry) => entry.options.id)

/**
 * 起一份装着假服务的上下文并装配插件。
 *
 * @param options - 覆盖默认值的服务与开关。
 * @returns 夹具读数。
 */
function setup(options = {}) {
  const dom = options.dom ?? installDom()
  const slots = fakeSlots()
  // 左侧栏入口是槽位注册项：预置在这里，`seed` 会通知订阅者（等价于插件晚于 ui-sidebar 装载）。
  if (options.panels !== undefined) slots.seed('sidebar.panellist', options.panels)
  const shortcuts = fakeShortcuts({ platform: options.platform ?? 'windows' })
  const form = options.form ?? fakeConfigForm({ value: { models: options.choices ?? DEFAULT_CHOICES } })
  const configForms = options.configForms ?? fakeConfigForms(form)
  const sessions = options.sessions ?? fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1', title: '会话 1', updatedAt: 1 } },
    modelSelection: {
      lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
      next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' },
    },
  })
  const remote = options.remote ?? fakeRemote({ catalog: options.catalog ?? DEFAULT_CATALOG })
  const services = { slots, shortcuts }
  if (options.withConfigForms !== false) services.configForms = configForms
  if (options.withSessions !== false) services.sessions = sessions
  if (options.withRemote !== false) services.remote = remote
  if (options.layout !== undefined) services.layout = options.layout
  const ctx = fakeCtx(services)
  apply(ctx)

  const overlay = slots.registered.find((entry) => entry.options?.name === 'shell.overlay')
  const section = slots.registered.find((entry) => entry.options?.name === 'settings.section')
  const overlayProps = overlay?.options.inject?.()
  const sectionProps = section?.options.inject?.()

  return {
    dom,
    slots,
    shortcuts,
    form,
    configForms,
    sessions,
    remote,
    layout: options.layout,
    ctx,
    overlay,
    section,
    overlayProps,
    sectionProps,
    store: overlayProps?.store,
    data: overlayProps?.data,
    /** 浮层 HTML。 */
    html: () => renderSlotEntry(overlay),
    /** 设置页 HTML。 */
    settingsHtml: () => renderSlotEntry(section),
    /** 打开浮层（派发一次固定通道的 primary+alt+U，按默认的 Windows 平台是 Ctrl+Alt+U）。 */
    async open() {
      shortcuts.fire(fixedKeydown())
      await tick()
    },
  }
}

/** 从浮层 HTML 里读候选行。 */
function rowsOf(html) {
  if (!html.includes(`${PALETTE_ROOT_ATTR}=""`)) return []
  return [...html.matchAll(/<button[^>]*aria-selected="(true|false)"[^>]*>(.*?)<\/button>/gs)].map(([, selected, body]) => ({
    selected,
    title: /dsh-quick-menu-name">([^<]*)</.exec(body)?.[1],
    current: body.includes('dsh-quick-menu-current'),
    badges: [...body.matchAll(/dsh-quick-menu-badge[^>]*>([^<]*)</g)].map(([, badge]) => badge),
  }))
}

console.log('--- C① 固定行、浮层与设置页都挂上了 ---')
{
  const { ctx, slots, shortcuts, overlay, section, dom } = setup()
  check('声明了依赖', inject, ['slots', 'shortcuts', 'locale'])
  check('请求的依赖', ctx.requested, ['slots', 'shortcuts', 'locale'])
  check('没有缺失的依赖', ctx.missing, [])
  check('一条固定行', shortcuts.commands.map((command) => command.id), [MODEL_SWITCH_ID])
  check('固定行分组', shortcuts.commands.map((command) => command.group), ['application'])
  check('Windows 键帽是 Ctrl+Alt+U', shortcuts.commands[0].keys, ['Ctrl', 'Alt', 'U'])
  check('固定行声明 primary+alt+U', shortcuts.commands[0].bindings, [{ code: 'KeyU', modifiers: ['primary', 'alt'] }])
  check('固定输入观察者', shortcuts.observerCount(), 1)
  check('终端捕获监听', dom.windowListenerCount(), 1)
  check('等槽位声明后才注册', slots.injected, ['shell.overlay', 'settings.section'])
  check('浮层注册项', [overlay.options.id, overlay.options.order, typeof overlay.options.inject], [name, 70, 'function'])
  check('设置页注册项', [section.options.id, section.options.order], [name, 70])
  check('设置页导航标题', typeof section.options.label, 'function')
  check('交出去的是组件本体', [typeof overlay.component, typeof section.component], ['function', 'function'])
  check('浮层业务 props', Object.keys(overlay.options.inject()), ['store', 'data', 'query', 'view', 'effortView', 'onBack', 't'])
  check('设置页业务 props', Object.keys(section.options.inject()), ['data', 'actions', 't'])
  check('设置页标题渲染', section.options.label(), '快捷命令面板')
  check('未打开时浮层不渲染', renderSlotEntry(overlay), '')
}

console.log('--- C② Ctrl+Alt+U 打开:候选来自设置、目录名补上、当前行被选中 ---')
{
  const fixture = setup()
  await fixture.open()
  check('这一次按键被消费', fixture.shortcuts.consumeCalls(), 1)
  const rows = rowsOf(fixture.html())
  check('浮层出来了', fixture.store.getSnapshot().open, true)
  check('顶部两行模型 + 两行操作', rows.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', '新建工作树', '团队协作'])
  check('模型行带「模型」角标', rows.slice(0, 2).map((row) => row.badges), [['模型'], ['模型']])
  check('操作行带「操作」角标', rows.slice(2).map((row) => row.badges), [['操作'], ['操作']])
  check('行带类型标记', [fixture.html().includes('data-kind="action"'), fixture.html().includes('data-kind="model"')], [true, true])
  checkTrue('「当前」排在「模型」角标后面', fixture.html().indexOf('dsh-quick-menu-badge-type') < fixture.html().indexOf('dsh-quick-menu-current'))
  check('当前行被标出来', rows.map((row) => row.current), [true, false, false, false])
  check('初始选中当前模型而不是操作行', rows.map((row) => row.selected), ['true', 'false', 'false', 'false'])
  check('计数分开报模型与操作', fixture.html().includes('2 个模型 · 2 个操作'), true)
  check('拉过一次目录', fixture.remote.catalogCalls.length, 1)
}

console.log('--- C③ Enter 切换模型:走 session.selectModel,成功后关闭 ---')
{
  const fixture = setup()
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('ArrowDown')
  fixture.dom.pressKey('Enter')
  await tick()
  check('请求带上会话、提供方、模型与强度', fixture.remote.selectCalls, [{
    sessionId: 's1',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  }])
  check('成功后关闭浮层', fixture.store.getSnapshot().open, false)
  check('当前选择跟着走', fixture.data.getSnapshot().current, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
  check('没有残留错误', fixture.data.getSnapshot().error, null)
  off()
}

console.log('--- C④ 切换失败:浮层留在原地并显示 Host 的错误 ---')
{
  const remote = fakeRemote({
    catalog: DEFAULT_CATALOG,
    selectResult: { ok: false, error: { code: 'session/writer-held', message: '另一个 DSH 正在使用这个会话' } },
  })
  const fixture = setup({ remote })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  fixture.dom.pressKey('Enter')
  await tick()
  check('两步确认后带强度发出请求', fixture.remote.selectCalls, [{
    sessionId: 's1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  }])
  check('浮层保持打开', fixture.store.getSnapshot().open, true)
  check('错误写进数据快照', fixture.data.getSnapshot().error, '切换失败：session/writer-held: 另一个 DSH 正在使用这个会话')
  check('浮层层面上显示错误', fixture.html().includes('session/writer-held'), true)
  check('错误行带 role=alert', fixture.html().includes('role="alert"'), true)
  check('没有关闭', fixture.store.getSnapshot().open, true)
  off()
}

console.log('--- C③b 两步:先选模型,再选思考等级 ---')
{
  const fixture = setup()
  await fixture.open()
  await tick()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('第一次确认不发出选择请求', fixture.remote.selectCalls, [])
  check('进入思考等级步骤', [fixture.data.getSnapshot().stage, fixture.data.getSnapshot().stageModel], ['efforts', { provider: 'deepseek', model: 'deepseek-chat' }])
  check('候选换成目录强度,没有默认档', fixture.store.getSnapshot().entries.map((row) => row.title), ['Low', 'High'])
  check('浮层标题换成思考等级', fixture.html().includes('选择思考等级'), true)
  check('标题下带模型名', fixture.html().includes('模型：DeepSeek Chat · DeepSeek'), true)
  check('底栏提示 Esc 返回', fixture.html().includes('Esc 返回'), true)
  check('默认选中目录里最大的一档 High', fixture.store.getSnapshot().activeIndex, 1)
  check('当前强度带角标', rowsOf(fixture.html()).map((row) => row.current), [false, true])

  fixture.dom.pressKey('Enter')
  await tick()
  check('第二次确认带强度写回', fixture.remote.selectCalls, [{
    sessionId: 's1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  }])
  check('成功后关闭并回到第一步', [fixture.store.getSnapshot().open, fixture.data.getSnapshot().stage], [false, 'models'])
  off()
}

console.log('--- C③e 思考等级默认高亮最大一档,与会话当前强度无关 ---')
{
  const catalog = catalogOf([
    {
      provider: 'deepseek',
      model: 'deepseek-chat',
      name: 'DeepSeek Chat',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
      defaultEffort: 'high',
    },
  ])
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' } },
    modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' } },
  })
  const fixture = setup({
    catalog,
    sessions,
    choices: [{ provider: 'deepseek', model: 'deepseek-chat' }],
  })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('进入思考等级步骤', fixture.data.getSnapshot().stage, 'efforts')
  check('候选只有三档强度', fixture.store.getSnapshot().entries.map((row) => row.title), ['Low', 'High', 'Max'])
  check('默认高亮最大一档 Max', fixture.store.getSnapshot().activeIndex, 2)
  check('HTML 上高亮的是 Max', rowsOf(fixture.html()).map((row) => row.selected), ['false', 'false', 'true'])
  check('「当前」仍标在会话当前强度 Low 上', rowsOf(fixture.html()).map((row) => row.current), [true, false, false])
  fixture.dom.pressKey('Enter')
  await tick()
  check('直接确认写入最大强度', fixture.remote.selectCalls, [{
    sessionId: 's1',
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'max',
  }])
  off()
}

console.log('--- C③f 目录后台刷新在途:确认模型不等它回来 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, catalogGates: [undefined, gate.promise] })
  const fixture = setup({ remote })
  await fixture.open()
  check('打开后目录就绪', fixture.data.getSnapshot().catalogStatus, 'ready')
  // 设置页的「刷新模型目录」是强制刷新：第 2 次请求扣在 gate 上，模拟一次慢刷新。
  await tick()
  const refresh = fixture.sectionProps.actions.loadCatalog()
  await tick()
  check('刷新不再把状态打回 loading', fixture.data.getSnapshot().catalogStatus, 'ready')
  check('刷新中', fixture.data.getSnapshot().catalogRefreshing, true)
  check('确实又发了一次目录请求', fixture.remote.catalogCalls.length, 2)
  check('浮层不显示等待目录', fixture.html().includes('正在读取模型目录…'), false)
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('确认不等刷新就进入思考等级', fixture.data.getSnapshot().stage, 'efforts')
  check('还没有发出切换请求', fixture.remote.selectCalls, [])
  gate.resolve()
  await refresh
  check('刷新回来后仍是 ready', fixture.data.getSnapshot().catalogStatus, 'ready')
  check('刷新结束后不再标刷新中', fixture.data.getSnapshot().catalogRefreshing, false)
  off()
}

console.log('--- C③g 一份目录都没有时:确认等目录,浮层写明在等 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, catalogGates: [gate.promise] })
  const fixture = setup({ remote })
  await fixture.open()
  check('等目录时状态是 loading', fixture.data.getSnapshot().catalogStatus, 'loading')
  check('浮层写明正在读取目录', fixture.html().includes('正在读取模型目录…'), true)
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('目录没回来时停在模型步骤', fixture.data.getSnapshot().stage, 'models')
  check('没有发出切换请求', fixture.remote.selectCalls, [])
  gate.resolve()
  await tick(16)
  check('目录到了才进入思考等级', fixture.data.getSnapshot().stage, 'efforts')
  check('候选换成目录强度,没有默认档', fixture.store.getSnapshot().entries.map((row) => row.title), ['Low', 'High'])
  check('等待提示消失', fixture.html().includes('正在读取模型目录…'), false)
  check('此时目录就绪', fixture.data.getSnapshot().catalogStatus, 'ready')
  off()
}

console.log('--- C③h 连续打开浮层:新鲜窗口内不重复重建目录 ---')
{
  const fixture = setup()
  await fixture.open()
  check('第一次打开拉目录', fixture.remote.catalogCalls.length, 1)
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Escape')
  await tick()
  await fixture.open()
  check('窗口内重开不再重拉', fixture.remote.catalogCalls.length, 1)
  off()
}

console.log('--- C③i 后台刷新失败:保留上一次目录 ---')
{
  const remote = fakeRemote({
    catalogResults: [
      DEFAULT_CATALOG,
      { ok: false, error: { code: 'session/catalog', message: '目录暂时不可用' } },
    ],
  })
  const fixture = setup({ remote })
  await fixture.open()
  check('先有一份目录', fixture.data.getSnapshot().catalogStatus, 'ready')
  await tick()
  await fixture.sectionProps.actions.loadCatalog()
  await tick()
  check('失败不把状态降成 error', fixture.data.getSnapshot().catalogStatus, 'ready')
  check('失败原因留在 catalogError', fixture.data.getSnapshot().catalogError, 'session/catalog: 目录暂时不可用')
  check('目录分组还在', fixture.data.getSnapshot().groups.map((group) => group.id), ['deepseek', 'opencode-go'])
  check('浮层仍用目录名', fixture.html().includes('DeepSeek Chat'), true)
  check('设置页把失败写出来', fixture.settingsHtml().includes('目录暂时不可用'), true)
}

console.log('--- C③c 第二步 Esc 退回模型列表,并回到刚才那一行 ---')
{
  const fixture = setup()
  await fixture.open()
  await tick()
  // 组件挂载时也是这样把 onBack 交给安装函数的：第二步 Esc 走「返回」而不是「关闭」。
  const off = installPaletteKeys(fixture.store, fixture.dom.document, undefined, { back: fixture.overlayProps.onBack })
  fixture.dom.pressKey('Enter')
  await tick()
  check('进入第二步', fixture.data.getSnapshot().stage, 'efforts')
  const esc = fixture.dom.pressKey('Escape')
  await tick()
  check('Esc 被吞掉', [esc.defaultPrevented, esc.stopped], [true, true])
  check('退回模型步骤且浮层仍开着', [fixture.store.getSnapshot().open, fixture.data.getSnapshot().stage], [true, 'models'])
  check('候选回到模型列表', fixture.store.getSnapshot().entries.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', '新建工作树', '团队协作'])
  check('回到刚才确认的那一行', fixture.store.getSnapshot().activeIndex, 0)
  check('没有发出选择请求', fixture.remote.selectCalls, [])
  off()
}

console.log('--- C③j 退出浮层后把焦点交还输入框 ---')
{
  const fixture = setup()
  await fixture.open()
  check('只是打开:不碰输入框', fixture.sessions.focusCalls, [])
  // 模型步骤：组件装的是不带 back 的监听，Esc 直接关闭。
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Escape')
  await tick()
  check('Esc 关闭后聚焦主视图会话的输入框', fixture.sessions.focusCalls, ['s1'])
  off()

  // 第二步的 Esc 只是退回第一步，浮层还开着：不交还焦点。再按一次 Esc 才是退出。
  await fixture.open()
  const offBack = installPaletteKeys(fixture.store, fixture.dom.document, undefined, { back: fixture.overlayProps.onBack })
  fixture.dom.pressKey('Enter')
  await tick()
  fixture.dom.pressKey('Escape')
  await tick()
  check('第二步 Esc 只退回:焦点仍不交还', [fixture.store.getSnapshot().open, fixture.sessions.focusCalls], [true, ['s1']])
  // 组件在 stage 变成 models 时会重装不带 back 的监听；这里照做，再按的 Esc 才是关闭。
  offBack()
  const offModels = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Escape')
  await tick()
  check('再按 Esc 关闭才交还', fixture.sessions.focusCalls, ['s1', 's1'])
  offModels()
}

console.log('--- C③k 切换成功后关浮层:焦点同样交还输入框 ---')
{
  const fixture = setup()
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('ArrowDown')
  fixture.dom.pressKey('Enter')
  await tick()
  check('切完关掉浮层', fixture.store.getSnapshot().open, false)
  check('焦点交还输入框', fixture.sessions.focusCalls, ['s1'])
  off()
}

console.log('--- C③l 没有会话 / 没有 conversation 服务:关浮层静默跳过 ---')
{
  const fixture = setup({ sessions: fakeSessions({}) })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Escape')
  await tick()
  check('没有会话时不交还(也没有输入框)', [fixture.store.getSnapshot().open, fixture.sessions.focusCalls], [false, []])
  off()

  const noComposer = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1', title: '会话 1', updatedAt: 1 } },
    withComposer: false,
  })
  const fixture2 = setup({ sessions: noComposer })
  await fixture2.open()
  const off2 = installPaletteKeys(fixture2.store, fixture2.dom.document)
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    fixture2.dom.pressKey('Escape')
    await tick()
  } finally {
    console.warn = original
  }
  check('conversation 服务缺席时只是不动作', [fixture2.store.getSnapshot().open, noComposer.focusCalls], [false, []])
  check('缺席时也不报警', warnings, [])
  off2()
}

console.log('--- C③d 模型切换 await 期间切会话:旧回包不写进 s2 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, selectGate: gate.promise })
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
    modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
  })
  const fixture = setup({ remote, sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(1)
  fixture.dom.pressKey('Enter')
  await tick()
  check('请求属于 s1 且还停在等 Host', fixture.remote.selectCalls, [{
    sessionId: 's1',
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  }])
  check('等待期间标记 pending', fixture.data.getSnapshot().pending, true)

  sessions.list.setCurrent('s2')
  await tick()
  check('切到 s2 后当前选择是 s2 自己的投影', fixture.data.getSnapshot().current, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  })
  check('切到 s2 后旧切换不再阻塞新会话', fixture.data.getSnapshot().pending, false)

  gate.resolve({ ok: true, value: { selected: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } })
  await tick()
  check('s1 的回包没有改写 s2 的当前选择', fixture.data.getSnapshot().current, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  })
  check('s1 的回包只清掉 pending', fixture.data.getSnapshot().pending, false)
  check('旧回包没有留下错误', fixture.data.getSnapshot().error, null)
  check('旧回包没有关掉当前浮层', fixture.store.getSnapshot().open, true)
  off()
}

console.log('--- C③e 模型切换失败 / 抛错且会话已切走:旧错误不写进 s2 ---')
{
  const gate = deferred()
  const remote = fakeRemote({
    catalog: DEFAULT_CATALOG,
    selectResult: { ok: false, error: { code: 'session/writer-held', message: '另一个 DSH 正在使用这个会话' } },
    selectGate: gate.promise,
  })
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
    modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
  })
  const fixture = setup({ remote, sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(1)
  fixture.dom.pressKey('Enter')
  await tick()
  sessions.list.setCurrent('s2')
  await tick()
  gate.resolve()
  await tick()
  check('Host 的旧失败原因没有落进 s2', fixture.data.getSnapshot().error, null)
  check('失败回包也清掉 pending', fixture.data.getSnapshot().pending, false)
  check('s2 的当前选择不被旧失败影响', fixture.data.getSnapshot().current, {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
  })
  check('失败回包没有关掉当前浮层', fixture.store.getSnapshot().open, true)
  off()
}
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, selectGate: gate.promise })
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
    modelSelection: { next: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
  })
  const fixture = setup({ remote, sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(1)
  fixture.dom.pressKey('Enter')
  await tick()
  sessions.list.setCurrent('s2')
  await tick()
  gate.reject(new Error('连接断开'))
  await tick()
  check('旧异常没有落进 s2', fixture.data.getSnapshot().error, null)
  check('异常回包也清掉 pending', fixture.data.getSnapshot().pending, false)
  check('异常回包没有关掉当前浮层', fixture.store.getSnapshot().open, true)
  off()
}

console.log('--- C③f 模型切换 await 期间关闭并重开浮层:旧确认不关新浮层 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, selectGate: gate.promise })
  const fixture = setup({ remote })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(1)
  fixture.dom.pressKey('Enter')
  await tick()
  check('旧确认还停在等 Host', fixture.data.getSnapshot().pending, true)

  fixture.store.close()
  await tick()
  await fixture.open()
  check('重开的浮层是开着的', fixture.store.getSnapshot().open, true)

  gate.resolve({ ok: true, value: { selected: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } })
  await tick()
  check('旧确认没有关掉用户重开的浮层', fixture.store.getSnapshot().open, true)
  check('切换本身仍然生效', fixture.data.getSnapshot().current, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
  check('成功后 pending 清掉', fixture.data.getSnapshot().pending, false)
  off()
}

console.log('--- C⑤ 没有打开的会话:浮层照常打开,确认时给出提示 ---')
{
  const sessions = fakeSessions({})
  const fixture = setup({ sessions })
  await fixture.open()
  check('打开时就提示没有会话', fixture.data.getSnapshot().error, '当前没有打开的会话：先在左侧栏打开或新建一个会话，再切换模型。')
  check('没有会话时两个开关都不显示', rowsOf(fixture.html()).map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash'])
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('没有发出选择请求', fixture.remote.selectCalls, [])
  check('浮层没有关闭', fixture.store.getSnapshot().open, true)
  off()
}

console.log('--- C⑥ 远程服务缺席:打开不崩,确认给出可读错误 ---')
{
  const fixture = setup({ withRemote: false })
  const warnings = captureWarnings(() => {
    fixture.shortcuts.fire(fixedKeydown())
  })
  check('打开不报警', warnings, [])
  check('浮层打开', fixture.store.getSnapshot().open, true)
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  off()
  check('浮层还开着', fixture.store.getSnapshot().open, true)
  check('错误提示远程不可用', fixture.data.getSnapshot().error, '模型选择服务不可用（remote:session 尚未就绪）。')
}

console.log('--- C⑦ 设置服务晚到:先空列表,到位后补上 ---')
{
  const form = fakeConfigForm({ value: { models: DEFAULT_CHOICES } })
  const fixture = setup({ form, withConfigForms: false })
  check('还没有设置服务时是空列表', fixture.data.getSnapshot().choices, [])
  check('配置状态为不可用', fixture.data.getSnapshot().configStatus, 'unavailable')
  fixture.ctx.provide('configForms', fakeConfigForms(form))
  await tick()
  check('服务到位后候选补上', fixture.data.getSnapshot().choices, DEFAULT_CHOICES)
  await fixture.open()
  check('浮层候选跟着出现', rowsOf(fixture.html()).map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', '新建工作树', '团队协作'])
}

console.log('--- C⑦b 设置文档晚到且浮层已经打开:数据到位后选中行补到当前模型 ---')
{
  const form = fakeConfigForm({ value: { models: DEFAULT_CHOICES } })
  const fixture = setup({ form, withConfigForms: false })
  await fixture.open()
  check('打开时只有两行快捷操作', fixture.store.getSnapshot().entries.map((row) => row.key), ['action:worktree', 'action:team'])
  check('打开的落点是第一行操作', fixture.store.getSnapshot().activeIndex, 0)
  fixture.ctx.provide('configForms', fakeConfigForms(form))
  await tick()
  const state = fixture.store.getSnapshot()
  check('数据到位后候选补上', state.entries.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', '新建工作树', '团队协作'])
  check('选中行补到当前模型', state.entries[state.activeIndex].key, JSON.stringify(['deepseek', 'deepseek-chat', '']))
}

console.log('--- C⑦c 会话目录晚到:会话自己的选择到位后选中行补到真正的当前模型 ---')
{
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1', title: '会话 1', updatedAt: 1 } },
    modelSelection: {
      lastUsed: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
      next: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    },
  })
  const fixture = setup({ sessions, withSessions: false })
  await fixture.open()
  // 没有会话时先按目录默认值标出「当前」，落点停在那一行；会话到了再改到会话真正的选择上。
  const before = fixture.store.getSnapshot()
  check('先落在目录默认值上', before.entries[before.activeIndex].key, JSON.stringify(['deepseek', 'deepseek-chat', '']))
  fixture.ctx.provide('sessions', sessions)
  await tick()
  const after = fixture.store.getSnapshot()
  check('会话选择到位后选中真正的当前模型', after.entries[after.activeIndex].key, JSON.stringify(['opencode-go', 'deepseek-v4.1-flash', 'high']))
}

console.log('--- C⑦d 用户已经自己移动过选中行:晚到的数据不抢落点 ---')
{
  const form = fakeConfigForm({ value: { models: DEFAULT_CHOICES } })
  const fixture = setup({ form, withConfigForms: false })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('ArrowDown')
  await tick()
  check('用户移到了团队协作', fixture.store.getSnapshot().activeIndex, 1)
  fixture.ctx.provide('configForms', fakeConfigForms(form))
  await tick()
  off()
  const state = fixture.store.getSnapshot()
  check('数据到位后仍停在用户移到的行', state.entries[state.activeIndex].key, 'action:team')
}

console.log('--- C⑦e 正在筛选:晚到的数据不抢落点 ---')
{
  const form = fakeConfigForm({ value: { models: DEFAULT_CHOICES } })
  const fixture = setup({ form, withConfigForms: false })
  await fixture.open()
  fixture.overlayProps.query.set('chat')
  await tick()
  fixture.ctx.provide('configForms', fakeConfigForms(form))
  await tick()
  const state = fixture.store.getSnapshot()
  check('候选按筛选词留下', state.entries.map((row) => row.title), ['DeepSeek Chat'])
  check('选中行仍是命中的那一条', state.entries[state.activeIndex].key, JSON.stringify(['deepseek', 'deepseek-chat', '']))
}

console.log('--- C⑧ 全局捕获:Ctrl+Alt+U 在终端与页面里都被吞并打开浮层 ---')
{
  const fixture = setup()
  /** 一段最小的终端 DOM：`.xterm` 容器 + 里面的 textarea。 */
  const terminalPath = () => {
    const pane = { parent: null, xterm: false }
    const screen = { parent: pane, xterm: true }
    const textarea = { parent: screen, xterm: false }
    const closestOn = (node) => (selector) => {
      if (selector !== '.xterm') return null
      for (let current = node; current !== null; current = current.parent) {
        if (current.xterm) return current
      }
      return null
    }
    textarea.closest = closestOn(textarea)
    screen.closest = closestOn(screen)
    pane.closest = closestOn(pane)
    return [textarea, screen, pane]
  }
  const inTerminal = fixture.dom.pressWindowKey({ code: 'KeyU', key: 'u', ctrlKey: true, altKey: true, path: terminalPath() })
  check('终端内这一按被吞', [inTerminal.defaultPrevented, inTerminal.stopped], [true, true])
  check('终端内也打开了浮层', fixture.store.getSnapshot().open, true)

  fixture.store.close()
  const onPage = fixture.dom.pressWindowKey({ code: 'KeyU', key: 'u', ctrlKey: true, altKey: true, path: [{ closest: () => null }] })
  check('页面里（composer / 设置页）同样被吞', [onPage.defaultPrevented, onPage.stopped], [true, true])
  check('页面里也打开了浮层', fixture.store.getSnapshot().open, true)

  fixture.store.close()
  const otherKey = fixture.dom.pressWindowKey({ code: 'KeyP', key: 'p', ctrlKey: true, altKey: true, path: [{ closest: () => null }] })
  check('别的组合不拦截', [otherKey.defaultPrevented, otherKey.stopped], [false, false])

  const altgr = fixture.dom.pressWindowKey({
    code: 'KeyU',
    key: 'u',
    ctrlKey: true,
    altKey: true,
    getModifierState: (state) => state === 'AltGraph',
    path: [{ closest: () => null }],
  })
  check('AltGr+U 不打开浮层', fixture.store.getSnapshot().open, false)
  check('AltGr+U 不吞事件', [altgr.defaultPrevented, altgr.stopped], [false, false])
  const ime = fixture.dom.pressWindowKey({ code: 'KeyU', key: 'u', ctrlKey: true, altKey: true, keyCode: 229, path: [{ closest: () => null }] })
  check('keyCode 229 不打开浮层', fixture.store.getSnapshot().open, false)
  check('keyCode 229 不吞事件', [ime.defaultPrevented, ime.stopped], [false, false])

  fixture.ctx.dispose()
  check('卸载后撤掉全局捕获监听', fixture.dom.windowListenerCount(), 0)
  check('卸载后撤掉固定输入观察者', fixture.shortcuts.observerCount(), 0)
}

console.log('--- C⑨ 固定行被挤掉:这一按无主,捕获与固定通道都不出手 ---')
{
  const fixture = setup()
  fixture.shortcuts.dropFixed(MODEL_SWITCH_ID)
  fixture.shortcuts.fire(fixedKeydown())
  check('浮层不打开', fixture.store.getSnapshot().open, false)
  check('不消费这次按键', fixture.shortcuts.consumeCalls(), 0)

  const event = fixture.dom.pressWindowKey({ code: 'KeyU', key: 'u', ctrlKey: true, altKey: true, path: [{ closest: () => null }] })
  check('捕获监听也不抢这一按', [event.defaultPrevented, event.stopped], [false, false])
  check('捕获监听也不开浮层', fixture.store.getSnapshot().open, false)
}

console.log('--- C⑩ macOS:键帽是 ⌘⌥U,认 ⌘⌥U、不认 Ctrl+Alt+U ---')
{
  const fixture = setup({ platform: 'macos' })
  check('macOS 键帽是 ⌘⌥U', fixture.shortcuts.commands.map((command) => command.keys), [['⌘', '⌥', 'U']])
  fixture.shortcuts.fire(fixedKeydown())
  check('macOS 上 Ctrl+Alt+U 不打开', fixture.store.getSnapshot().open, false)
  check('不消费 Ctrl+Alt+U', fixture.shortcuts.consumeCalls(), 0)
  fixture.shortcuts.fire(fixedMacKeydown())
  check('macOS 上 ⌘⌥U 打开', fixture.store.getSnapshot().open, true)
  check('只消费命中的那一次', fixture.shortcuts.consumeCalls(), 1)
}

console.log('--- C⑩b 快捷操作:工作树与团队协作都能只用键盘切换 ---')
{
  const fixture = setup()
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('ArrowUp')
  check('从当前模型 ↑ 到团队协作', fixture.store.getSnapshot().activeIndex, 3)
  fixture.dom.pressKey('ArrowUp')
  check('再 ↑ 到新建工作树', fixture.store.getSnapshot().activeIndex, 2)
  fixture.dom.pressKey('Enter')
  await tick()
  check('Enter 请求工作树（基于 HEAD）', fixture.remote.worktreeCalls, [{ sessionId: 's1', from: null, name: null }])
  check('成功也不关闭浮层', fixture.store.getSnapshot().open, true)
  check('行状态变成已请求', fixture.data.getSnapshot().worktree?.request, { from: null })
  check('副标题只报开启', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:worktree').subtitle, '已开启')
  check('底栏提示 Enter 执行', fixture.html().includes('Enter 执行'), true)
  fixture.dom.pressKey('Enter')
  await tick()
  check('再按一次取消请求', fixture.remote.cancelCalls, [{ sessionId: 's1' }])
  check('行状态回到未请求', fixture.data.getSnapshot().worktree?.request, null)
  check('副标题只报关闭', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:worktree').subtitle, '已关闭')

  fixture.dom.pressKey('ArrowDown')
  fixture.dom.pressKey('Enter')
  await tick()
  check('开启团队协作', fixture.remote.teamCalls, [{ sessionId: 's1', enabled: true }])
  check('状态跟着变', fixture.data.getSnapshot().team, { enabled: true })
  check('角标变成已开启', fixture.html().includes('已开启'), true)
  fixture.dom.pressKey('Enter')
  await tick()
  check('再按一次关闭', fixture.remote.teamCalls[1], { sessionId: 's1', enabled: false })
  check('关闭后状态', fixture.data.getSnapshot().team, { enabled: false })
  off()
}

console.log('--- C⑩b2 关闭浮层再打开:刚写入的开关状态不被旧投影盖回去 ---')
{
  // 工作树：worktree UI 流只在打开时推过一帧，写入后没有新帧；从 `sessionWorktree` 投影重建
  // （客户端视图里没有 request）会让重开变回关闭。
  const worktreeFixture = setup()
  await worktreeFixture.open()
  const offWorktree = installPaletteKeys(worktreeFixture.store, worktreeFixture.dom.document)
  worktreeFixture.store.select(worktreeFixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:worktree'))
  worktreeFixture.dom.pressKey('Enter')
  await tick()
  check('工作树写入后开启', worktreeFixture.store.getSnapshot().entries.find((row) => row.key === 'action:worktree').subtitle, '已开启')
  worktreeFixture.store.close()
  await tick()
  await worktreeFixture.open()
  check('重开后工作树仍是开启', worktreeFixture.store.getSnapshot().entries.find((row) => row.key === 'action:worktree').subtitle, '已开启')
  offWorktree()

  // 团队协作：会话目录里的投影还是写前的 false，重开时不能被它盖回去。
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' } },
    projections: { agentTeam: { enabled: false } },
  })
  const teamFixture = setup({ sessions })
  await teamFixture.open()
  const offTeam = installPaletteKeys(teamFixture.store, teamFixture.dom.document)
  teamFixture.store.select(teamFixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:team'))
  teamFixture.dom.pressKey('Enter')
  await tick()
  check('团队写入后开启', teamFixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已开启')
  teamFixture.store.close()
  await tick()
  await teamFixture.open()
  check('重开后团队仍是开启', teamFixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已开启')
  check('目录里迟到的旧值没有覆盖写入结果', teamFixture.data.getSnapshot().team, { enabled: true })
  sessions.list.setProjections({ agentTeam: { enabled: true } })
  await tick()
  check('投影追上目标后仍显示开启', teamFixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已开启')
  sessions.list.setProjections({ agentTeam: { enabled: false } })
  await tick()
  check('别处改回关闭后跟着变', teamFixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已关闭')
  offTeam()
}

console.log('--- C⑩b3 换会话后不沿用上一条会话的写入状态 ---')
{
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
    projections: { agentTeam: { enabled: false } },
  })
  const fixture = setup({ sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:team'))
  fixture.dom.pressKey('Enter')
  await tick()
  check('s1 开启团队', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已开启')
  sessions.list.setCurrent('s2')
  await tick()
  check('换到 s2 后团队回到关闭', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已关闭')
  check('换会话后数据快照也回到关闭', fixture.data.getSnapshot().team, { enabled: false })
  off()
}

console.log('--- C⑩b4 快捷操作 await 期间切会话:回包不写进 s2、不挡住下一次操作 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, teamGate: gate.promise })
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
    projections: { agentTeam: { enabled: false } },
  })
  const fixture = setup({ remote, sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:team'))
  fixture.dom.pressKey('Enter')
  await tick()
  check('团队写入属于 s1 且还停在等 Host', fixture.remote.teamCalls, [{ sessionId: 's1', enabled: true }])
  check('等待期间标记 actionPending', fixture.data.getSnapshot().actionPending, 'team')

  sessions.list.setCurrent('s2')
  await tick()
  check('切到 s2 后团队状态是 s2 自己的投影', fixture.data.getSnapshot().team, { enabled: false })
  check('切会话后旧操作的 pending 不阻塞新会话', fixture.data.getSnapshot().actionPending, null)

  gate.resolve()
  await tick()
  check('s1 的回包没有覆盖 s2 的团队状态', fixture.data.getSnapshot().team, { enabled: false })
  check(
    's2 的团队行副标题仍报关闭',
    fixture.store.getSnapshot().entries.find((row) => row.key === 'action:team')?.subtitle,
    '已关闭',
  )
  check('旧回包没有留下错误', fixture.data.getSnapshot().error, null)

  // 下一次 Enter 必须作用在 s2 上（从被 s1 覆盖后的状态出发会发出 enabled:false）。
  const teamRow = fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:team')
  fixture.store.select(teamRow)
  fixture.dom.pressKey('Enter')
  await tick()
  check('下一次操作使用 s2', fixture.remote.teamCalls[1], { sessionId: 's2', enabled: true })
  off()
}

console.log('--- C⑩b5 工作树请求 await 期间切会话:回包不写进 s2 ---')
{
  const gate = deferred()
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, worktreeGate: gate.promise })
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1' }, s2: { id: 's2' } },
  })
  const fixture = setup({ remote, sessions })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:worktree'))
  fixture.dom.pressKey('Enter')
  await tick()
  check('工作树请求属于 s1 且还停在等 Host', fixture.remote.worktreeCalls, [{ sessionId: 's1', from: null, name: null }])
  check('等待期间标记 actionPending', fixture.data.getSnapshot().actionPending, 'worktree')

  sessions.list.setCurrent('s2')
  await tick()
  check('切到 s2 后工作树回到 s2 的读数', fixture.data.getSnapshot().worktree, null)
  check('切会话后旧操作的 pending 不阻塞新会话', fixture.data.getSnapshot().actionPending, null)

  gate.resolve()
  await tick()
  check('s1 的回包没有覆盖 s2 的工作树状态', fixture.data.getSnapshot().worktree, null)
  const worktreeRow = fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:worktree')
  check('s2 的工作树行仍报关闭', fixture.store.getSnapshot().entries[worktreeRow]?.subtitle, '已关闭')
  check('旧回包没有留下错误', fixture.data.getSnapshot().error, null)

  fixture.store.select(worktreeRow)
  fixture.dom.pressKey('Enter')
  await tick()
  check('下一次操作使用 s2', fixture.remote.worktreeCalls[1], { sessionId: 's2', from: null, name: null })
  off()
}

console.log('--- C⑩c 快捷操作失败与不可用:留在浮层里给可读原因 ---')
{
  const remote = fakeRemote({
    catalog: DEFAULT_CATALOG,
    worktreeResult: { ok: false, error: { code: 'worktreeUi/session-started', message: '会话已开始' } },
  })
  const fixture = setup({ remote })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:worktree'))
  fixture.dom.pressKey('Enter')
  await tick()
  check('失败原因带 Host 错误码', fixture.data.getSnapshot().error, '新建工作树失败：worktreeUi/session-started: 会话已开始')
  check('失败也留在浮层', fixture.store.getSnapshot().open, true)
  check('浮层上能看到错误', fixture.html().includes('worktreeUi/session-started'), true)
  off()
}
{
  // 工作树状态来自 worktree UI 流：客户端 `sessionWorktree` 投影只保留已创建的工作树，
  // 光看它读不出「请求中」，已创建时流里的 `worktree.created` 才是开启依据。
  const remote = fakeRemote({
    catalog: DEFAULT_CATALOG,
    followFrames: [{
      checkout: { state: 'ready' },
      worktree: {
        editable: false,
        request: null,
        created: { path: '/tmp/wt', branch: 'forge/s1', from: null, baseCommit: 'abc', repositoryRoot: '/repo' },
      },
    }],
  })
  const fixture = setup({ remote })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  check('已创建时副标题只报开启', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:worktree').subtitle, '已开启')
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'action:worktree'))
  fixture.dom.pressKey('Enter')
  await tick()
  check('不会为已创建的工作树再发请求', fixture.remote.worktreeCalls, [])
  check('提示已有工作树', fixture.data.getSnapshot().error, '当前会话已经有工作树：forge/s1。')
  off()
}
{
  const base = fakeRemote({ catalog: DEFAULT_CATALOG })
  const fixture = setup({ remote: { models: base.models, session: base.session } })
  await fixture.open()
  check('缺 worktree UI / 团队链路时两个开关都不显示', fixture.store.getSnapshot().entries.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash'])
  check('没有开关行时计数只报模型', fixture.html().includes('2 个模型'), true)
}
{
  const fixture = setup({ sessions: fakeSessions({}) })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  check('没有会话时两个开关都不显示', fixture.store.getSnapshot().entries.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash'])
  fixture.store.select(0)
  fixture.dom.pressKey('Enter')
  await tick()
  fixture.dom.pressKey('Enter')
  await tick()
  check('没有会话时提示先建会话', fixture.data.getSnapshot().error, '当前没有打开的会话：先在左侧栏打开或新建一个会话，再切换模型。')
  check('没有会话时不会调用远程', fixture.remote.worktreeCalls, [])
  off()
}
{
  // 工作区不是 Git 仓库：worktree UI 的 checkout.state 是 none，工作树行整行隐藏；团队行照常显示。
  const remote = fakeRemote({ catalog: DEFAULT_CATALOG, followFrames: [{ checkout: { state: 'none' } }] })
  const fixture = setup({ remote })
  await fixture.open()
  check('非 Git 仓库时没有工作树行，团队行保留', fixture.store.getSnapshot().entries.map((row) => row.title), ['DeepSeek Chat', 'DeepSeek V4.1 Flash', '团队协作'])
  check('计数不算工作树操作', fixture.html().includes('2 个模型 · 1 个操作'), true)
  check('团队行副标题只报状态', fixture.store.getSnapshot().entries.find((row) => row.key === 'action:team').subtitle, '已关闭')
  check('工作树状态读到了 none', fixture.data.getSnapshot().checkout, 'none')
}

console.log('--- C⑩d 快捷操作不显示中间态,只有结果与错误 ---')
{
  const fixture = setup()
  await fixture.open()
  fixture.data.set({ actionPending: 'team' })
  await tick()
  check('不显示团队保存中间态', fixture.html().includes('正在保存团队协作设置'), false)
  fixture.data.set({ actionPending: 'worktree' })
  await tick()
  check('不显示工作树设置中间态', fixture.html().includes('正在设置工作树'), false)
  fixture.data.set({ actionPending: null, pending: true })
  await tick()
  check('模型切换的进行中提示仍然保留', fixture.html().includes('正在切换模型…'), true)
  check('状态区始终在（高度稳定）', fixture.html().includes('dsh-quick-menu-status'), true)
}

console.log('--- C⑮ 左侧栏入口:排在模型与操作之后(菜单末尾),当前面板带角标 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS, active: 'proxy' })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  check('模型行在最前,入口行接在模型与操作之后', fixture.store.getSnapshot().entries.slice(0, 9).map((row) => row.title), [
    'DeepSeek Chat', 'DeepSeek V4.1 Flash', '新建工作树', '团队协作',
    '插件', '自动化任务', '代码评审', '分流路由', '反向代理',
  ])
  check('入口行 key 带 panel: 前缀', fixture.store.getSnapshot().entries.slice(4, 9).map((row) => row.key), PANEL_IDS.map((id) => `panel:${id}`))
  check('入口行副标题是面板 id', fixture.store.getSnapshot().entries.slice(4, 9).map((row) => row.subtitle), PANEL_IDS)
  check('当前面板行多一枚「当前面板」角标', fixture.store.getSnapshot().entries.find((row) => row.key === 'panel:proxy').badges, ['入口', '当前面板'])
  check('其余入口只带「入口」角标', fixture.store.getSnapshot().entries.find((row) => row.key === 'panel:plugins').badges, ['入口'])
  check('计数把入口单独报出来', fixture.html().includes('2 个模型 · 2 个操作 · 5 个入口'), true)
  check('打开时选中行落在最前面的当前模型', fixture.store.getSnapshot().activeIndex, 0)
}

console.log('--- C⑯ 入口行 Enter:切到那个面板、关浮层,但不抢输入框焦点 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  const index = fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'panel:proxy')
  fixture.store.select(index)
  check('选中入口行时底栏提示 Enter 打开', fixture.html().includes('Enter 打开'), true)
  fixture.dom.pressKey('Enter')
  await tick()
  check('走 layout.selectPanel', layout.calls, ['proxy'])
  check('成功后关闭浮层', fixture.store.getSnapshot().open, false)
  check('不把焦点抢回输入框', fixture.sessions.focusCalls, [])
  off()
}

console.log('--- C⑯b 停在别的面板上按 Esc:不把焦点塞进隐藏的输入框 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS, active: 'plugins' })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Escape')
  await tick()
  check('浮层关闭', fixture.store.getSnapshot().open, false)
  check('停在入口面板上时不交还输入框焦点', fixture.sessions.focusCalls, [])

  layout.setActive(null)
  fixture.store.open(() => {}, 0)
  await tick()
  fixture.dom.pressKey('Escape')
  await tick()
  check('回到对话主视图后照常交还焦点', fixture.sessions.focusCalls, ['s1'])
  off()
}

console.log('--- C⑰ 当前面板角标跟着别处切面板 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  layout.setActive('schedules')
  await tick()
  check('切到别的面板后角标跟过去', fixture.store.getSnapshot().entries.find((row) => row.key === 'panel:schedules').badges, ['入口', '当前面板'])
  check('原来的面板恢复普通角标', fixture.store.getSnapshot().entries.find((row) => row.key === 'panel:plugins').badges, ['入口'])
}

console.log('--- C⑱ 槽位注册晚到 / 变化:入口行跟着补上、重读文案 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS })
  const fixture = setup({ layout })
  await fixture.open()
  check('还没有入口注册时没有入口行', fixture.store.getSnapshot().entries.some((row) => row.key.startsWith('panel:')), false)
  fixture.slots.seed('sidebar.panellist', PANEL_ENTRIES)
  await tick()
  check('注册到达后入口行补上', fixture.store.getSnapshot().entries.filter((row) => row.key.startsWith('panel:')).map((row) => row.title), [
    '插件', '自动化任务', '代码评审', '分流路由', '反向代理',
  ])
  fixture.slots.seed('sidebar.panellist', [
    { options: { id: 'plugins', order: 0, label: 'Plugins' } },
  ])
  await tick()
  check('注册项变化后重读注册项', fixture.store.getSnapshot().entries.filter((row) => row.key.startsWith('panel:')).map((row) => row.title), ['Plugins'])
}

console.log('--- C⑲ layout 晚到:入口行整族晚一步出现,不挡住浮层 ---')
{
  const fixture = setup({ panels: PANEL_ENTRIES })
  await fixture.open()
  check('layout 缺席时入口行整族不出现', fixture.store.getSnapshot().entries.some((row) => row.key.startsWith('panel:')), false)
  fixture.ctx.provide('layout', fakeLayout({ panels: PANEL_IDS, active: 'plugins' }))
  await tick()
  check('layout 到位后入口行补上', fixture.store.getSnapshot().entries.filter((row) => row.key.startsWith('panel:')).length, 5)
  check('当前面板角标来自晚到的 layout', fixture.store.getSnapshot().entries.find((row) => row.key === 'panel:plugins').badges, ['入口', '当前面板'])
}

console.log('--- C⑳ 面板在确认时已被卸载:错误留在浮层里,不关也不抢焦点 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.store.select(fixture.store.getSnapshot().entries.findIndex((row) => row.key === 'panel:plugins'))
  layout.unregister('plugins')
  fixture.dom.pressKey('Enter')
  await tick()
  check('浮层保持打开', fixture.store.getSnapshot().open, true)
  check('Host 的抛错折成可读文案', fixture.data.getSnapshot().error, '打开入口失败：layout.selectPanel: main panel "plugins" is not registered')
  check('浮层上能看到错误', fixture.html().includes('is not registered'), true)
  check('没有把焦点抢回输入框', fixture.sessions.focusCalls, [])
  off()
}

console.log('--- C㉑ 输入筛选:中英文都能过滤,选中回到第一行,换步骤 / 重开都清空 ---')
{
  const layout = fakeLayout({ panels: PANEL_IDS })
  const fixture = setup({ layout, panels: PANEL_ENTRIES })
  await fixture.open()
  const { query } = fixture.overlayProps
  const keysOf = () => fixture.store.getSnapshot().entries.map((row) => row.key)
  check('打开时没有筛选词', query.getSnapshot(), '')
  check('打开时列出全部候选', fixture.store.getSnapshot().entries.length, 9)

  query.set('插件')
  await tick()
  check('中文查询只剩命中的入口', keysOf(), ['panel:plugins'])
  check('筛选后选中第一行', fixture.store.getSnapshot().activeIndex, 0)
  check('计数按命中数报', fixture.html().includes('1 个入口'), true)

  query.set('chat')
  await tick()
  check('英文查询命中模型名', fixture.store.getSnapshot().entries.map((row) => row.title), ['DeepSeek Chat'])
  check('没有命中的类别不再出现在计数里', fixture.html().includes('个入口'), false)

  query.set('')
  await tick()
  check('清空查询词后候选恢复', fixture.store.getSnapshot().entries.length, 9)
  check('清空查询词后选中行回到当前模型', fixture.store.getSnapshot().entries[fixture.store.getSnapshot().activeIndex].key, JSON.stringify(['deepseek', 'deepseek-chat', '']))

  // 筛选到一行再 Enter:确认的是留下来的那一行，而不是候选原下标那行。
  query.set('flash')
  await tick()
  const off = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('筛选后 Enter 确认命中的模型', fixture.remote.selectCalls.map((call) => call.model), ['deepseek-v4.1-flash'])
  off()

  // 进入第二步（选思考等级）时清掉上一个筛选词，否则等级列表会被它过滤没。
  fixture.store.close()
  await fixture.open()
  query.set('deepseek chat')
  await tick()
  check('筛选到带思考等级的模型', fixture.store.getSnapshot().entries.map((row) => row.key).length, 1)
  const offEfforts = installPaletteKeys(fixture.store, fixture.dom.document)
  fixture.dom.pressKey('Enter')
  await tick()
  check('进入第二步', fixture.data.getSnapshot().stage, 'efforts')
  check('进入第二步时清空筛选词', query.getSnapshot(), '')
  check('第二步候选没有被上一个词过滤', fixture.store.getSnapshot().entries.length, 2)
  offEfforts()
  // 退回第一步要按稳定 key 找回刚才那一行：进第二步时清过筛选，用下标会落到第一行模型上。
  const offBack = installPaletteKeys(fixture.store, fixture.dom.document, undefined, { back: fixture.overlayProps.onBack })
  fixture.dom.pressKey('Escape')
  await tick()
  check('第二步 Esc 退回模型列表', [fixture.store.getSnapshot().open, fixture.data.getSnapshot().stage], [true, 'models'])
  check('退回后仍选中刚才那个模型', fixture.store.getSnapshot().entries[fixture.store.getSnapshot().activeIndex].key, JSON.stringify(['deepseek', 'deepseek-chat', '']))
  offBack()

  // 带词关掉再打开：从头开始，不残留上一次的词。
  fixture.store.close()
  query.set('zzz')
  await tick()
  await fixture.open()
  check('重开时清掉上次的筛选词', query.getSnapshot(), '')
  check('重开后候选完整', fixture.store.getSnapshot().entries.length, 9)
}

console.log('--- C㉑b 分页:打开对齐当前所在页,筛选重分页,清空回当前页 ---')
{
  const modelCount = 23
  const catalog = catalogOf(Array.from({ length: modelCount }, (_, index) => ({
    provider: 'deepseek',
    model: `m-${index + 1}`,
    name: `模型 ${index + 1}`,
  })))
  const choices = Array.from({ length: modelCount }, (_, index) => ({ provider: 'deepseek', model: `m-${index + 1}` }))
  const current = { provider: 'deepseek', model: 'm-15' }
  const sessions = fakeSessions({
    current: 's1',
    byId: { s1: { id: 's1', title: '会话 1', updatedAt: 1 } },
    modelSelection: { lastUsed: current, next: current },
  })
  const fixture = setup({ choices, catalog, sessions })
  await fixture.open()
  const opened = fixture.store.getSnapshot()
  check('模型排在操作之前:打开直接对齐第 2 页并选中当前模型', [opened.offset, opened.activeIndex], [10, 14])
  check('打开时选中的是第 15 个模型', opened.entries[opened.activeIndex].title, '模型 15')
  check('打开时窗口从第 11 项起共 10 项', opened.entries.slice(opened.offset, opened.offset + 10).length, 10)

  const { query } = fixture.overlayProps
  query.set('m-23')
  await tick()
  const filtered = fixture.store.getSnapshot()
  check('筛选后只剩第 23 个模型并重新从第 1 页分页', [filtered.entries.length, filtered.offset, filtered.activeIndex], [1, 0, 0])
  check('筛选结果渲染的是命中的模型', fixture.html().includes('模型 23'), true)

  query.set('')
  await tick()
  const cleared = fixture.store.getSnapshot()
  check('清空筛选回到当前模型所在页并选中它', [cleared.offset, cleared.activeIndex], [10, 14])
  check('清空后选中的仍是当前模型', cleared.entries[cleared.activeIndex].title, '模型 15')
  check('清空后没有残留筛选行数', cleared.entries.length, 25)
}

console.log('--- C⑪ 设置页:添加与删除都写回 models 字段 ---')
{
  const fixture = setup()
  const account = fixture.sectionProps
  const actions = account.actions
  const data = account.data

  await actions.add({ provider: 'deepseek', model: 'deepseek-reasoner' })
  check('写入了一次 mutate', fixture.form.calls.length, 1)
  check('按路径整份替换 models', fixture.form.calls[0].ops, [{
    op: 'set',
    path: ['models'],
    value: [
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
      { provider: 'deepseek', model: 'deepseek-reasoner' },
    ],
  }])
  check('数据快照跟着更新', data.getSnapshot().choices.length, 3)

  await actions.remove({ provider: 'deepseek', model: 'deepseek-chat' })
  check('删除也走同一条写入', fixture.form.calls.length, 2)
  check('删除后的列表', fixture.form.calls[1].ops[0].value, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    { provider: 'deepseek', model: 'deepseek-reasoner' },
  ])
  check('删除也反映到快照', data.getSnapshot().choices.map((choice) => choice.model), ['deepseek-v4.1-flash', 'deepseek-reasoner'])

  await actions.add({ provider: 'deepseek', model: 'deepseek-chat' })
  await actions.add({ provider: 'deepseek', model: 'deepseek-chat' })
  check('重复添加不会多发一次写入', fixture.form.calls.length, 3)
}

console.log('--- C⑫ 设置写入被拒:显示原因,列表不变 ---')
{
  const form = fakeConfigForm({ value: { models: DEFAULT_CHOICES }, accept: false })
  const fixture = setup({ form })
  const data = fixture.sectionProps.data
  await fixture.sectionProps.actions.add({ provider: 'deepseek', model: 'deepseek-reasoner' })
  check('Host 拒绝后列表不变', data.getSnapshot().choices, DEFAULT_CHOICES)
  check('错误写进写回状态', data.getSnapshot().writeError, 'Host 拒绝了这次写入：设置不可写，或列表没有通过校验。')
  check('设置页显示错误', fixture.settingsHtml().includes('Host 拒绝了这次写入'), true)
  checkTrue('写入完成后不再标记 writing', data.getSnapshot().writing === false)
}

console.log('--- C⑬ 设置页首屏:列表、当前与说明 ---')
{
  const fixture = setup()
  // 真实设置页挂载后会自己拉目录；SSR 不跑 effect，这里先把目录喂进快照。
  fixture.sectionProps.data.set({ groups: DEFAULT_CATALOG.value.groups })
  const html = fixture.settingsHtml()
  checkTrue('设置页根标记', html.includes(`${SETTINGS_ROOT_ATTR}=""`))
  checkTrue('标题', html.includes('快捷命令面板'))
  checkTrue('列表里两项', html.includes('DeepSeek Chat') && html.includes('DeepSeek V4.1 Flash'))
  checkTrue('当前会话标出来', html.includes('当前会话：DeepSeek Chat · DeepSeek · High'))
  check('浮层文案单位', MODEL_VIEW.unit, '个模型')
}

console.log('--- C⑭ remote:session 晚到:不崩、设置页有按钮、链路一到就补拉目录 ---')
{
  const fixture = setup({ withRemote: false })
  const data = fixture.sectionProps.data
  await fixture.sectionProps.actions.loadCatalog()
  check('链路未就绪时落到错误态', data.getSnapshot().catalogStatus, 'error')
  checkTrue('错误提示点名 remote:session', data.getSnapshot().catalogError.includes('remote:session'))
  checkTrue('设置页仍渲染「添加模型」按钮', fixture.settingsHtml().includes('添加模型'))

  fixture.ctx.provide('remote', fakeRemote({ catalog: DEFAULT_CATALOG }))
  await tick()
  check('remote 到位后自动补拉目录', data.getSnapshot().catalogStatus, 'ready')
  check('补拉后目录分组', data.getSnapshot().groups.map((group) => group.id), ['deepseek', 'opencode-go'])
  checkTrue('浮层候选也随目录换名', fixture.overlayProps.store.getSnapshot().entries.some((row) => row.title === 'DeepSeek Chat'))
}

finish()
