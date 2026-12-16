/**
 * 上下文占用读数补丁的测试：四态（打上 / 已打 / 锚点缺失 / 结构无效）、写入 / rebuilt /
 * 原文备份 / 卸载恢复、轮询登记与各条失败路径只告警不抛错。
 *
 * 运行：`node test/patch.test.mjs`（或 pnpm test 跑全部）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  MARKER,
  PATCHED_PANEL_PERCENT,
  PATCHED_READING,
  UPSTREAM_ID,
  backupPathFor,
  installContextMeterPatch,
  patchBundleText,
  validatePatchedText,
} from '../src/context-meter-patch.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 与上游 packed bundle 同形的一小段文本（压缩写法）。 */
const BUNDLE = '/* upstream */;function formatTokens(value,t){return String(value)}function ContextMeter({useProjection,t,Portal}){const percent=context.percent;const reading=`${percent}%`;const label=t(`context.aria`,{percent:reading});const aria=t(`context.aria`,{percent:reading});const figures=`~${formatTokens(context.usedTokens,t)} / ${formatTokens(context.contextWindow,t)}`;return (0,react_jsx_runtime.jsx)(`span`,{className:ContextMeter_module_css_default.percent,children:reading})}\n'

/** 临时目录里放一份 bundle；测试结束由调用方清理。 */
const dir = mkdtempSync('/private/tmp/dsh-context-meter-tokens-')
let serial = 0

/** 新建一个「磁盘上的产物 + 假 clientModules」组合。 */
function fixture(source) {
  const path = join(dir, `client-${serial += 1}.js`)
  writeFileSync(path, source)
  const calls = []
  return {
    path,
    backup: backupPathFor(path),
    calls,
    modules: {
      clientPath(id) {
        calls.push(['clientPath', id])
        return path
      },
      rebuilt(id) {
        calls.push(['rebuilt', id])
        return 'rev-next'
      },
    },
  }
}

/** 记录 info / warn 的诊断输出。 */
function diagnostics() {
  const lines = { info: [], warn: [] }
  return {
    lines,
    info: message => { lines.info.push(message) },
    warn: message => { lines.warn.push(message) },
  }
}

/** 某个方法被调用了几次。 */
function countCalls(calls, name) {
  return calls.filter(([method]) => method === name).length
}

// ---- 纯文本四态 ----

const patchedResult = patchBundleText(BUNDLE)
check('锚点在时判为 patched', patchedResult.status, 'patched')
checkTrue('补丁文本带当前版本标记', patchedResult.text?.includes(`/*${MARKER}*/`) === true)
checkTrue('补丁文本不再含原百分比读数', patchedResult.text?.includes('const reading=`${percent}%`;') === false)
checkTrue('读数改成 usedTokens/contextWindow', patchedResult.text?.includes(PATCHED_READING) === true)
checkTrue('面板百分比槽保留 percent', patchedResult.text?.includes(PATCHED_PANEL_PERCENT) === true)
check('打完后结构校验通过', validatePatchedText(patchedResult.text), undefined)
check('已打过的文本判为 already', patchBundleText(patchedResult.text ?? '').status, 'already')
check('陌生文本判为 missing', patchBundleText('const x=1;\n').status, 'missing')
check('缺 formatTokens 判为 missing', patchBundleText('const reading=`${percent}%`;').status, 'missing')
check(
  '缺面板百分比槽判为 missing',
  patchBundleText('function formatTokens(value,t){return String(value)}const reading=`${percent}%`;t(`context.aria`,{percent:reading});t(`context.aria`,{percent:reading});formatTokens(context.usedTokens,t);formatTokens(context.contextWindow,t)').status,
  'missing',
)
check(
  '悬停提示不再读共享读数判为 missing',
  patchBundleText('function formatTokens(value,t){return String(value)}const percent=context.percent;const reading=`${percent}%`;t(`context.aria`,{percent:reading});formatTokens(context.usedTokens,t);formatTokens(context.contextWindow,t);className:ContextMeter_module_css_default.percent,children:reading').status,
  'missing',
)
const brokenMarker = `/*${MARKER}*/const reading=` + '`${percent}%`;'
check('标记存在但结构不完整判为 invalid', patchBundleText(brokenMarker).status, 'invalid')
const duplicated = `${BUNDLE}${BUNDLE}`
check('锚点重复判为 missing', patchBundleText(duplicated).status, 'missing')

// ---- 写入 / rebuilt / 卸载恢复 ----

{
  const { path, backup, calls, modules } = fixture(BUNDLE)
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log)
  check('首次安装写入补丁', readFileSync(path, 'utf8').includes(`/*${MARKER}*/`), true)
  check('首次安装写入原文备份', readFileSync(backup, 'utf8'), BUNDLE)
  check('只 rebuilt 一次且带上游 id', calls.filter(([name]) => name === 'rebuilt'), [['rebuilt', UPSTREAM_ID]])
  check('记录一条 info', log.lines.info.length, 1)
  check('没有 warn', log.lines.warn.length, 0)
  dispose()
  check('卸载后恢复原文', readFileSync(path, 'utf8'), BUNDLE)
  check('卸载后清掉备份', existsSync(backup), false)
  check('卸载后 rebuilt 一次', countCalls(calls, 'rebuilt'), 2)
}

// ---- 幂等：已经打过且备份存在，卸载仍能恢复 ----

{
  const { path, backup, calls, modules } = fixture(patchedResult.text ?? '')
  writeFileSync(backup, BUNDLE)
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log)
  check('已打过时文件不变', readFileSync(path, 'utf8'), patchedResult.text)
  check('已打过时不 rebuilt', countCalls(calls, 'rebuilt'), 0)
  check('已打过时记录 info', log.lines.info.length, 1)
  dispose()
  check('已打过卸载时凭备份恢复原文', readFileSync(path, 'utf8'), BUNDLE)
  check('已打过卸载时清掉备份', existsSync(backup), false)
}

// ---- 已打过但没有备份：只告警，不误写 ----

{
  const { path, modules } = fixture(patchedResult.text ?? '')
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log)
  check('无备份时文件不变', readFileSync(path, 'utf8'), patchedResult.text)
  check('无备份时记录 warn', log.lines.warn.length, 1)
  dispose()
  check('无备份时卸载不动文件', readFileSync(path, 'utf8'), patchedResult.text)
}

// ---- 锚点缺失 / 结构无效：只告警 ----

{
  const original = 'const other=1;\n'
  const { path, calls, modules } = fixture(original)
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log)
  check('锚点缺失时文件不变', readFileSync(path, 'utf8'), original)
  check('锚点缺失时不 rebuilt', countCalls(calls, 'rebuilt'), 0)
  check('锚点缺失时记录 warn', log.lines.warn.length, 1)
  dispose()
}

{
  const { path, modules } = fixture(brokenMarker)
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log)
  check('结构无效时文件不变', readFileSync(path, 'utf8'), brokenMarker)
  check('结构无效时记录 warn', log.lines.warn.length, 1)
  dispose()
}

// ---- 服务端没有该 entry：只告警、不抛错 ----

{
  const log = diagnostics()
  const modules = {
    clientPath() { return undefined },
    rebuilt() { throw new Error('不应被调用') },
  }
  let threw = false
  try {
    installContextMeterPatch(modules, log)()
  } catch {
    threw = true
  }
  check('clientPath 为空不抛错', threw, false)
  check('clientPath 为空记录 warn', log.lines.warn.length, 1)
}

// ---- 卸载不覆盖别人改过的文件 ----

{
  const { path, modules } = fixture(BUNDLE)
  const dispose = installContextMeterPatch(modules, diagnostics())
  writeFileSync(path, `${BUNDLE}// dsh 升级替换了整个文件\n`)
  dispose()
  checkTrue('文件被替换后卸载不恢复', readFileSync(path, 'utf8').includes('dsh 升级替换了整个文件'))
}

// ---- 产物登记有延迟：轮询到就绪再打 ----

{
  const { path, backup } = fixture(BUNDLE)
  let calls = 0
  const modules = {
    clientPath() {
      calls += 1
      return calls < 3 ? undefined : path
    },
    rebuilt() { return 'rev' },
  }
  const log = diagnostics()
  const dispose = installContextMeterPatch(modules, log, { retryMs: 5, timeoutMs: 500 })
  await new Promise(resolve => setTimeout(resolve, 60))
  check('轮询后写入补丁', readFileSync(path, 'utf8').includes(`/*${MARKER}*/`), true)
  check('轮询后写入备份', existsSync(backup), true)
  check('轮询期间没有 warn', log.lines.warn.length, 0)
  check('登记前访问了几次', calls >= 3, true)
  dispose()
  check('轮询成功后卸载恢复', readFileSync(path, 'utf8'), BUNDLE)
}

{
  let calls = 0
  const modules = {
    clientPath() { calls += 1; return undefined },
    rebuilt() { throw new Error('不应被调用') },
  }
  const log = diagnostics()
  let threw = false
  let dispose = () => {}
  try {
    dispose = installContextMeterPatch(modules, log, { retryMs: 5, timeoutMs: 20 })
    await new Promise(resolve => setTimeout(resolve, 80))
  } catch {
    threw = true
  }
  dispose()
  check('超时后不抛错', threw, false)
  check('超时后记录 warn', log.lines.warn.length, 1)
  check('超时后仍在轮询过', calls >= 2, true)
}

rmSync(dir, { recursive: true, force: true })
finish()
