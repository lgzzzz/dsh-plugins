/**
 * 提示词区段契约：用一个假的 ctx 调 apply()，锁住注入通路与正文形状。
 *
 * 锁四件事：`ctx.inject(['systemPrompt'])` 之后注册的是 `section`（不是别的事件）；
 * 区段名固定、可被同名覆盖；`interpolate: false` 让 `extraRules` 里的 `{{...}}` 不被当变量；
 * `enabled: false` 时不注册任何区段。
 *
 * 运行：`node test/section.test.mjs`。
 */
import assert from 'node:assert/strict'
import plugin, { Config, DEFAULT_ORDER, SECTION_NAME, SRP_PROMPT, composePrompt, name } from '../index.ts'

assert.equal(name, 'dsh-prompt-single-responsibility', '导出 name 与包名一致')

/** 假 Context：只实现 apply() 用到的 ctx.inject，并记录注册的区段。 */
function fakeContext() {
  const sections = []
  const injected = []
  const ctx = {
    inject(services, callback) {
      injected.push(services)
      callback({
        systemPrompt: {
          section(options) {
            sections.push(options)
            return () => {}
          },
        },
      })
    },
  }
  return { ctx, sections, injected }
}

// 默认配置：注册一条区段

{
  const { ctx, sections, injected } = fakeContext()
  plugin.apply(ctx, undefined)

  assert.deepEqual(injected, [['systemPrompt']], '只在 systemPrompt 服务就绪后注册')
  assert.equal(sections.length, 1, '默认配置注册一个区段')

  const [section] = sections
  assert.equal(section.name, SECTION_NAME, '区段名固定：同名注册按最近一条覆盖')
  assert.equal(section.name, 'prompt-single-responsibility:policy', '区段名与文档一致')
  assert.equal(section.order, DEFAULT_ORDER, '默认顺序 650')
  assert.equal(section.interpolate, false, '关闭变量插值：extraRules 按字面进入提示词')
  assert.equal(typeof section.text, 'function', '正文按装配时求值，改配置后下一次装配即生效')

  const text = section.text({})
  assert.equal(text, SRP_PROMPT, '没有补充要求时正文就是标准本身')
  assert.match(text, /单一职责/, '要求模型遵守单一职责原则')
  assert.match(text, /一个模块 \/ 文件 \/ 类 \/ 函数 \/ 组件只做一件事/, '写明适用范围')
  assert.match(text, /只为一个原因修改/, '给出「一个修改理由」的判断标准')
  assert.match(text, /前端组件同样适用/, '前端组件也在范围内')
  assert.match(text, /不按行数/, '拒绝按行数机械拆分')
  assert.match(text, /不为拆而拆/, '给出不拆的边界')
  assert.match(text, /不顺手重构无关代码/, '限制本次改动的范围')
  assert.match(text, /交付前自检/, '给出可执行的收尾检查')
}

// 补充要求：追加在标准之后，按字面保留 {{...}}

{
  const { ctx, sections } = fakeContext()
  plugin.apply(ctx, { extraRules: '  本仓库禁止 barrel 文件。{{project}} 规则照此执行。  ' })
  const text = sections[0].text({})

  assert.ok(text.startsWith(SRP_PROMPT), '标准仍在最前面')
  assert.match(text, /额外要求（来自 dsh-prompt-single-responsibility 配置）：/, '补充要求带来源说明')
  assert.ok(text.endsWith('本仓库禁止 barrel 文件。{{project}} 规则照此执行。'), '补充要求原样保留（首尾去空白、不解析变量）')
  assert.equal(text.includes('{{project}}'), true, '{{...}} 插值被关闭，不会引发未解析变量错误')
}

// 自定义顺序

{
  const { ctx, sections } = fakeContext()
  plugin.apply(ctx, { order: 700 })
  assert.equal(sections[0].order, 700, 'order 可覆盖')
}

// 关闭：不注册区段

{
  const { ctx, sections, injected } = fakeContext()
  plugin.apply(ctx, { enabled: false })
  assert.deepEqual(injected, [], '关闭时连 systemPrompt 都不注入')
  assert.equal(sections.length, 0, '关闭时不注册区段')
}

// 正文合成是纯函数

assert.equal(composePrompt('   '), SRP_PROMPT, '空白补充要求不产生空段落')
assert.equal(composePrompt(''), SRP_PROMPT, '空串补充要求不产生空段落')
assert.ok(composePrompt('x').startsWith(`${SRP_PROMPT}\n\n`), '补充要求与标准之间空一行')

// 配置默认值

assert.equal(Config({}).order, DEFAULT_ORDER, 'Config 的默认 order 与常量一致')
assert.equal(Config({}).enabled, true, 'Config 默认开启')
