/**
 * 审批卡片防误触守卫：统一的 2 秒冷却、Enter / Esc 语义、Space 原生激活阻断与前台模态判定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CARD_COOLDOWN_MS,
  MODAL_SELECTOR,
  blocksImeTailNative,
  cooldownRemaining,
  createCompositionGuard,
  enterActivationAllowed,
  isCardCoolingDown,
  isCooldownLocked,
  isTextInputType,
  isTopmostModal,
  keyDirective,
  monotonicNow,
  spaceTargetKind,
  syncCardCooldown,
} from '../src/client/approval-guard.ts'

const STATE = { coolingDown: false, busy: false, spaceTarget: 'other' }

/** 一次 keydown 的最小字段。 */
const facts = (overrides = {}) => ({ key: 'a', ...overrides })

test('冷却常量统一为 2 秒', () => {
  assert.equal(CARD_COOLDOWN_MS, 2000)
})

test('冷却统一 2 秒：首次、直接换卡、清空后重新出现都计满；同一 key 不延长', () => {
  const first = syncCardCooldown(null, 'approval:1', 1000)
  assert.deepEqual(first, { key: 'approval:1', until: 3000 })
  assert.equal(syncCardCooldown(first, 'approval:1', 1500), first, '轮询 / 重新渲染不延长同一张卡')
  assert.equal(syncCardCooldown(first, 'approval:1', 5000), first, '冷却到点后仍保留截止点')
  const next = syncCardCooldown(first, 'approval:2', 2000)
  assert.deepEqual(next, { key: 'approval:2', until: 4000 }, 'A 直接切到 B 仍计满 2 秒')
  assert.equal(syncCardCooldown(next, null, 2500), null, '队列清空即释放')
  const reopened = syncCardCooldown(null, 'approval:2', 9000)
  assert.deepEqual(reopened, { key: 'approval:2', until: 11000 }, '清空后重新出现仍计满 2 秒')
  const switchedAgain = syncCardCooldown(reopened, 'approval:3', 12000)
  assert.deepEqual(switchedAgain, { key: 'approval:3', until: 14000 }, '直接换卡即使上一张已计时很久也是 2 秒')
})

test('冷却边界：1999ms 仍锁定，2000ms 解锁；剩余时间不为负', () => {
  const cooldown = syncCardCooldown(null, 'k', 0)
  assert.equal(isCardCoolingDown(cooldown, 'k', 0), true)
  assert.equal(isCardCoolingDown(cooldown, 'k', 1999.999), true)
  assert.equal(isCardCoolingDown(cooldown, 'k', 2000), false, '恰好 2 秒时可操作')
  assert.equal(isCardCoolingDown(cooldown, 'other', 0), false, 'key 对不上不算这张卡在冷却')
  assert.equal(isCardCoolingDown(cooldown, null, 0), false)
  assert.equal(isCardCoolingDown(null, 'k', 0), false)
  assert.equal(cooldownRemaining(cooldown, 0), 2000)
  assert.equal(cooldownRemaining(cooldown, 1500), 500)
  assert.equal(cooldownRemaining(cooldown, 2500), 0)
  assert.equal(cooldownRemaining(null, 0), 0)
})

test('直接换卡边界：1999ms 仍锁定，2000ms 解锁', () => {
  const first = syncCardCooldown(null, 'a', 0)
  const switched = syncCardCooldown(first, 'b', 100)
  assert.deepEqual(switched, { key: 'b', until: 2100 })
  assert.equal(isCardCoolingDown(switched, 'b', 100), true)
  assert.equal(isCardCoolingDown(switched, 'b', 2099.999), true)
  assert.equal(isCardCoolingDown(switched, 'b', 2100), false, '换卡恰好 2 秒时可操作')
  assert.equal(cooldownRemaining(switched, 100), 2000)
  assert.equal(cooldownRemaining(switched, 2100), 0)
})

test('首帧 / 换卡还没有截止点时一律锁定，避免 React 延迟提交吃掉冷却', () => {
  assert.equal(isCooldownLocked(null, 'k', 0), true, '卡片出现但 effect 还没设截止点')
  const cooldown = syncCardCooldown(null, 'k', 100)
  assert.equal(isCooldownLocked(cooldown, 'k', 2099), true)
  assert.equal(isCooldownLocked(cooldown, 'k', 2100), false)
  assert.equal(isCooldownLocked(cooldown, 'other', 100), true, '换卡后的首帧尚未有本卡截止点')
  assert.equal(isCooldownLocked(cooldown, null, 100), false, '没有卡片时不锁定')
  assert.equal(isCooldownLocked(null, null, 0), false)
})

test('冷却时长可注入，便于测试', () => {
  assert.deepEqual(syncCardCooldown(null, 'k', 50, 500), { key: 'k', until: 550 })
})

test('Enter 无修饰键时始终是同意 / 提交，不受焦点目标类别影响', () => {
  for (const spaceTarget of ['activation', 'text', 'other']) {
    assert.equal(keyDirective(facts({ key: 'Enter' }), { ...STATE, spaceTarget }), 'allow')
  }
  assert.equal(keyDirective(facts({ key: 'Enter', code: 'NumpadEnter' }), STATE), 'allow')
})

test('Enter 在冷却中、提交中、长按重复、带修饰键、IME 组合中或已消费时不作答', () => {
  assert.equal(keyDirective(facts({ key: 'Enter' }), { ...STATE, coolingDown: true }), 'block')
  assert.equal(keyDirective(facts({ key: 'Enter' }), { ...STATE, busy: true }), 'block')
  assert.equal(keyDirective(facts({ key: 'Enter', repeat: true }), STATE), 'block')
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    assert.equal(keyDirective(facts({ key: 'Enter', [modifier]: true }), STATE), 'block', `${modifier}+Enter 不得同意`)
  }
  assert.equal(keyDirective(facts({ key: 'Enter', isComposing: true }), STATE), 'pass', 'IME 选词不提交')
  assert.equal(keyDirective(facts({ key: 'Enter', keyCode: 229 }), STATE), 'pass')
  assert.equal(keyDirective(facts({ key: 'Enter', defaultPrevented: true }), STATE), 'pass')
})

test('Esc 无修饰键时始终是拒绝 / 取消，不受焦点目标类别影响', () => {
  for (const spaceTarget of ['activation', 'text', 'other']) {
    assert.equal(keyDirective(facts({ key: 'Escape' }), { ...STATE, spaceTarget }), 'reject')
  }
})

test('Esc 在冷却中、提交中、长按重复、带修饰键或 IME 组合中时不作答', () => {
  assert.equal(keyDirective(facts({ key: 'Escape' }), { ...STATE, coolingDown: true }), 'block')
  assert.equal(keyDirective(facts({ key: 'Escape' }), { ...STATE, busy: true }), 'block')
  assert.equal(keyDirective(facts({ key: 'Escape', repeat: true }), STATE), 'block')
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    assert.equal(keyDirective(facts({ key: 'Escape', [modifier]: true }), STATE), 'block', `${modifier}+Escape 不得拒绝`)
  }
  assert.equal(keyDirective(facts({ key: 'Escape', isComposing: true }), STATE), 'pass', 'IME 取消候选词不拒绝')
  assert.equal(keyDirective(facts({ key: 'Escape', keyCode: 229 }), STATE), 'pass')
  assert.equal(keyDirective(facts({ key: 'Escape', defaultPrevented: true }), STATE), 'pass')
})

test('Space 只在激活型目标上拦下；文本输入与其它目标照常', () => {
  assert.equal(keyDirective(facts({ key: ' ' }), { ...STATE, spaceTarget: 'activation' }), 'block')
  assert.equal(keyDirective(facts({ key: ' ' }), { ...STATE, spaceTarget: 'text' }), 'pass')
  assert.equal(keyDirective(facts({ key: ' ' }), { ...STATE, spaceTarget: 'other' }), 'pass')
  assert.equal(keyDirective(facts({ key: 'Spacebar' }), { ...STATE, spaceTarget: 'activation' }), 'block')
  assert.equal(keyDirective(facts({ key: 'Unidentified', code: 'Space' }), { ...STATE, spaceTarget: 'activation' }), 'block')
  assert.equal(
    keyDirective(facts({ key: ' ', shiftKey: true }), { ...STATE, spaceTarget: 'activation' }),
    'block',
    'Shift+Space 也不能激活按钮',
  )
  assert.equal(
    keyDirective(facts({ key: ' ' }), { ...STATE, spaceTarget: 'activation', coolingDown: true }),
    'block',
  )
})

test('Tab 在前台卡片上被拦下且不移动焦点；方向键、PageUp、字母等其它键放行', () => {
  assert.equal(keyDirective(facts({ key: 'Tab' }), STATE), 'block')
  assert.equal(keyDirective(facts({ key: 'Tab', shiftKey: true }), STATE), 'block', 'Shift+Tab 也不放焦点离开')
  assert.equal(keyDirective(facts({ key: 'Tab', ctrlKey: true }), STATE), 'block')
  assert.equal(keyDirective(facts({ key: 'Tab', isComposing: true }), STATE), 'pass', 'IME 组合中不抢 Tab')
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'a', 'Home', 'End', 'Shift']) {
    assert.equal(keyDirective(facts({ key }), STATE), 'pass', `${key} 应放行`)
  }
})

test('IME：compositionend 后迟到的收尾 keydown 让给 IME，且只让一次；keyup / blur 复位', () => {
  const guard = createCompositionGuard()
  assert.equal(guard.guards(false, undefined), false)
  guard.start()
  assert.equal(guard.guards(false, undefined), true, '组合中')
  guard.end()
  assert.equal(guard.guards(false, undefined), true, 'compositionend 后迟到首个 keydown')
  assert.equal(guard.guards(false, undefined), false, 'compositionend 保护只消费一次')
  guard.start()
  guard.end()
  guard.release()
  assert.equal(guard.guards(false, undefined), false, 'keyup 后复位')
  guard.start()
  guard.end()
  guard.blur()
  assert.equal(guard.guards(false, undefined), false, '窗口失焦后复位')
  assert.equal(guard.guards(true, undefined), true, 'isComposing 仍保护')
  assert.equal(guard.guards(false, 229), true, 'keyCode 229 仍保护')
})

test('compositionGuard 让 Enter / Esc / Tab / Space 全部让给 IME', () => {
  for (const key of ['Enter', 'Escape', 'Tab', ' ']) {
    assert.equal(keyDirective(facts({ key, compositionGuard: true }), STATE), 'pass', `${key} 在组合保护中不处理`)
  }
  assert.equal(keyDirective(facts({ key: 'Enter', compositionGuard: true, repeat: true }), STATE), 'pass')
})

test('compositionend 后迟到的收尾键不让原生提交 / 激活 / 移焦点；真组合中不拦', () => {
  for (const key of ['Enter', 'Escape', 'Tab', ' ']) {
    assert.equal(blocksImeTailNative(facts({ key }), true), true, `${key} 迟到收尾要拦原生默认`)
    assert.equal(blocksImeTailNative(facts({ key }), false), false, '未被组合保护时不拦')
    assert.equal(blocksImeTailNative(facts({ key, isComposing: true }), true), false, '真组合中交还 IME')
    assert.equal(blocksImeTailNative(facts({ key, keyCode: 229 }), true), false)
  }
  assert.equal(blocksImeTailNative(facts({ key: 'a' }), true), false, '普通字符不拦')
})

test('Enter 激活守卫：冷却中 / 提交中 / sudo 提示过期时都不允许', () => {
  assert.equal(enterActivationAllowed({ coolingDown: false, busy: false, expired: false }), true)
  assert.equal(enterActivationAllowed({ coolingDown: true, busy: false, expired: false }), false)
  assert.equal(enterActivationAllowed({ coolingDown: false, busy: true, expired: false }), false)
  assert.equal(enterActivationAllowed({ coolingDown: false, busy: false, expired: true }), false)
  assert.equal(enterActivationAllowed({ coolingDown: true, busy: true, expired: true }), false)
})

test('文本输入类型判定：只有可输入文本的 input 类型才允许空格', () => {
  for (const type of [undefined, '', 'text', 'password', 'search', 'email', 'url', 'tel', 'number']) {
    assert.equal(isTextInputType(type), true, `${String(type)} 应为文本输入`)
  }
  for (const type of ['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'date']) {
    assert.equal(isTextInputType(type), false, `${type} 不是文本输入`)
  }
})

/** 最小元素夹具：按调用方需要的选择器回答 closest。 */
function fakeTarget(fields = {}) {
  const element = {
    isContentEditable: fields.isContentEditable ?? false,
    type: fields.type,
    closest(selector) {
      if (selector === 'textarea') return fields.textarea === true ? element : null
      if (selector === 'input') return fields.input === true ? element : null
      if (selector === 'select') return fields.select === true ? element : null
      if (selector.includes('button, a[href], summary')) return fields.activation === true ? element : null
      if (selector.includes('[contenteditable=')) return fields.contenteditable === true ? element : null
      return null
    },
  }
  return element
}

test('spaceTargetKind：按钮 / 复选框 / summary / select 是激活型；密码框 / textarea / contenteditable 是文本', () => {
  assert.equal(spaceTargetKind(fakeTarget({ activation: true })), 'activation')
  assert.equal(spaceTargetKind(fakeTarget({ input: true, type: 'checkbox' })), 'activation')
  assert.equal(spaceTargetKind(fakeTarget({ input: true, type: 'radio' })), 'activation')
  assert.equal(spaceTargetKind(fakeTarget({ input: true, type: 'password' })), 'text')
  assert.equal(spaceTargetKind(fakeTarget({ input: true, type: 'text' })), 'text')
  assert.equal(spaceTargetKind(fakeTarget({ input: true })), 'text')
  assert.equal(spaceTargetKind(fakeTarget({ textarea: true })), 'text')
  assert.equal(spaceTargetKind(fakeTarget({ select: true })), 'activation')
  assert.equal(spaceTargetKind(fakeTarget({ isContentEditable: true })), 'text')
  assert.equal(spaceTargetKind(fakeTarget({ contenteditable: true })), 'text')
  assert.equal(spaceTargetKind(fakeTarget()), 'other')
  assert.equal(spaceTargetKind(null), 'other')
})

test('前台模态判定：只有文档顺序最后一个 modal 是本卡时才处理键盘', () => {
  const root = { role: 'dialog' }
  const other = { role: 'dialog' }
  assert.equal(isTopmostModal(root, [other, root]), true, '本卡在最后（例如被后挂的 portal 覆盖）')
  assert.equal(isTopmostModal(root, [root]), true)
  assert.equal(isTopmostModal(root, [root, other]), false, '其它浮层后来居上时让出键盘')
  assert.equal(isTopmostModal(root, [other]), false)
  assert.equal(isTopmostModal(root, []), false)
  assert.equal(isTopmostModal(null, [root]), false)
  assert.match(MODAL_SELECTOR, /role="dialog"/)
  assert.match(MODAL_SELECTOR, /aria-modal="true"/)
  assert.match(MODAL_SELECTOR, /data-menu-popup/)
})

test('单调时钟返回有限数字', () => {
  assert.equal(typeof monotonicNow(), 'number')
  assert.ok(Number.isFinite(monotonicNow()))
})
