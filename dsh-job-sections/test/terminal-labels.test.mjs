/**
 * `src/terminal-labels.ts` 的行为测试：字典里的终端词条能凑齐 `TerminalBlock` 要的那份标签，
 * 并把行号 / 信号 / 退出码 / 隐藏行数这类参数填进文案。
 *
 * 纯函数，不碰 React：断言的是真实中文文案与参数替换，不是渲染结果。
 */
import { zh } from '../src/locales.ts'
import { terminalLabels } from '../src/terminal-labels.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 最小翻译函数：查中文词典并把 `{name}` 占位换成参数；查不到时返回键名，好让断言暴露缺键。 */
function translate(key, params = {}) {
  const template = zh[key] ?? key
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    template,
  )
}

const labels = terminalLabels(translate)

// 1. 固定文案与中文词典一致（用键名兜底时会在这里露出来）
check('没有退出码', labels.noExitCode, '没有退出码')
check('运行中', labels.running, '运行中')
check('失败', labels.failed, '失败')
check('完成', labels.done, '完成')
check('复制', labels.copy, '复制')
check('已复制', labels.copied, '已复制')
check('暂无输出', labels.noOutput, '暂无输出')
check('收起 aria', labels.collapseAria, '收起输出')
check('收起文案', labels.collapse, '收起')

// 2. 带参数的标签把参数填进文案
check('命令行按行号格式化', labels.commandLine(2), '命令行 2')
check('信号格式化', labels.signal('SIGTERM'), '信号 SIGTERM')
check('退出码格式化', labels.exitCode(1), '退出码 1')
check('展开 aria 带隐藏行数', labels.expandAria(5), '展开隐藏的 5 行')
check('展开文案带隐藏行数', labels.expand(5), '展开 5 行')

// 3. 每一个标签都落在真实词条上，而不是退回键名
for (const key of Object.keys(zh).filter(name => name.startsWith('terminal.'))) {
  checkTrue(`词条 ${key} 有中文文案`, zh[key].length > 0 && !zh[key].startsWith('terminal.'))
}

finish()
