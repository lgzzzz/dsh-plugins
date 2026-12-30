/**
 * 启动期单文件卡片补丁的测试：四态（打上 / 已打 / 锚点缺失 / 结构无效）、旧版升级、
 * 写后只 `rebuilt` 一次、原文备份、跨「重启」卸载恢复，以及各条失败路径只告警不抛错。
 *
 * 运行：`node test/single-card.test.mjs`（或 pnpm test 跑全部）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LEGACY_MARKER,
  LEGACY_V2_MARKER,
  MARKER,
  PATCHED,
  UPSTREAM_ID,
  backupPathFor,
  installSingleCardPatch,
  isInsertionOnly,
  patchBundleText,
  validatePatchedText,
} from '../src/single-card.ts'
import { check, checkTrue, finish } from './card-helpers.mjs'

/** 与上游 packed bundle 同形的一小段文本。 */
const BUNDLE = '/* upstream */;const singleFile=changes.total===1?changes.files[0]:void 0;const foldable=changes.files.length>4;\n'

/** 旧版补丁产物：无版本标记。 */
const LEGACY_BUNDLE = `/* upstream */;const singleFile=void 0;/*${LEGACY_MARKER}*/const foldable=changes.files.length>4;\n`

/** 旧版 v2 补丁产物：带 `:v2` 标记。 */
const LEGACY_V2_BUNDLE = `/* upstream */;const singleFile=void 0;/*${LEGACY_V2_MARKER}*/const foldable=changes.files.length>4;\n`

/** 临时目录里放一份 bundle；测试结束由调用方清理。 */
const dir = mkdtempSync(join(tmpdir(), 'dsh-single-card-'))
let serial = 0

/**
 * 新建一个「磁盘上的产物 + 假 clientModules」组合。
 * @param {string} source - 初始全文。
 * @returns {{ path: string, backup: string, modules: object, calls: unknown[][] }} 组合。
 */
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
checkTrue('补丁文本保留原单文件表达式', patchedResult.text?.includes('changes.total===1?changes.files[0]:void 0') === true)
checkTrue('v3 补丁只插入、不删改原文', isInsertionOnly(BUNDLE, patchedResult.text ?? ''))
checkTrue('v3 补丁使原文变长', (patchedResult.text?.length ?? 0) > BUNDLE.length)
checkTrue('补丁行与常量一致', patchedResult.text?.includes(PATCHED) === true)
check('打完后结构校验通过', validatePatchedText(patchedResult.text), undefined)

const alreadyResult = patchBundleText(patchedResult.text ?? '')
check('已打过的文本判为 already', alreadyResult.status, 'already')

const legacyV1Result = patchBundleText(LEGACY_BUNDLE)
check('旧版 v1 补丁判为可升级 patched', legacyV1Result.status, 'patched')
check('旧版 v1 补丁标记为 legacyUpgraded', legacyV1Result.legacyUpgraded, true)
checkTrue('旧版 v1 升级后换成当前版本标记', legacyV1Result.text?.includes(`/*${MARKER}*/`) === true)
check('旧版 v1 升级同时还原干净原文', legacyV1Result.original, BUNDLE)
check('旧版 v1 升级结果与 v3 一致', legacyV1Result.text, patchedResult.text)

const legacyV2Result = patchBundleText(LEGACY_V2_BUNDLE)
check('旧版 v2 补丁判为可升级 patched', legacyV2Result.status, 'patched')
check('旧版 v2 补丁标记为 legacyUpgraded', legacyV2Result.legacyUpgraded, true)
checkTrue('旧版 v2 升级后换成当前版本标记', legacyV2Result.text?.includes(`/*${MARKER}*/`) === true)
check('旧版 v2 升级同时还原干净原文', legacyV2Result.original, BUNDLE)
check('旧版 v2 升级结果与 v3 一致', legacyV2Result.text, patchedResult.text)

check('陌生文本判为 missing', patchBundleText('const x=1;\n').status, 'missing')

const spaced = 'const singleFile = changes.total === 1 ? changes.files[0] : undefined;'
const spacedResult = patchBundleText(spaced)
check('容忍空白差异与 undefined', spacedResult.status, 'patched')
check('空白变体也通过结构校验', validatePatchedText(spacedResult.text), undefined)
checkTrue('空白变体同样只插入、不删改原文', isInsertionOnly(spaced, spacedResult.text ?? ''))
checkTrue('空白变体保留原表达式', spacedResult.text?.includes('changes.total === 1 ? changes.files[0] : undefined') === true)
check('空白变体补丁可幂等识别', patchBundleText(spacedResult.text ?? '').status, 'already')

const brokenMarker = `const singleFile=changes.total===1?changes.files[0]:void 0;/*${MARKER}*/`
check('标记存在但结构不完整判为 invalid', patchBundleText(brokenMarker).status, 'invalid')

// ---- 写入 / rebuilt / 卸载恢复 ----

{
  const { path, backup, calls, modules } = fixture(BUNDLE)
  const log = diagnostics()
  const dispose = installSingleCardPatch(modules, log)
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
  const dispose = installSingleCardPatch(modules, log)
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
  const dispose = installSingleCardPatch(modules, log)
  check('无备份时文件不变', readFileSync(path, 'utf8'), patchedResult.text)
  check('无备份时记录 warn', log.lines.warn.length, 1)
  dispose()
  check('无备份时卸载不动文件', readFileSync(path, 'utf8'), patchedResult.text)
}

// ---- 旧版补丁升级：写回新标记，同时还原干净原文备份 ----

{
  for (const [label, legacyBundle] of [['v1', LEGACY_BUNDLE], ['v2', LEGACY_V2_BUNDLE]]) {
    const { path, backup, modules } = fixture(legacyBundle)
    const log = diagnostics()
    const dispose = installSingleCardPatch(modules, log)
    const text = readFileSync(path, 'utf8')
    checkTrue(`旧版 ${label} 升级后换成当前标记`, text.includes(`/*${MARKER}*/`))
    check(`旧版 ${label} 升级后写入还原原文备份`, readFileSync(backup, 'utf8'), BUNDLE)
    check(`旧版 ${label} 升级没有恢复告警`, log.lines.warn.length, 0)
    dispose()
    check(`旧版 ${label} 升级后卸载恢复原文`, readFileSync(path, 'utf8'), BUNDLE)
    check(`旧版 ${label} 升级后卸载清掉备份`, existsSync(backup), false)
  }
}

// ---- 锚点缺失：只告警 ----

{
  const original = 'const other=1;\n'
  const { path, calls, modules } = fixture(original)
  const log = diagnostics()
  const dispose = installSingleCardPatch(modules, log)
  check('锚点缺失时文件不变', readFileSync(path, 'utf8'), original)
  check('锚点缺失时不 rebuilt', countCalls(calls, 'rebuilt'), 0)
  check('锚点缺失时记录 warn', log.lines.warn.length, 1)
  dispose()
}

// ---- 结构无效：只告警 ----

{
  const { path, modules } = fixture(brokenMarker)
  const log = diagnostics()
  const dispose = installSingleCardPatch(modules, log)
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
    installSingleCardPatch(modules, log)()
  } catch {
    threw = true
  }
  check('clientPath 为空不抛错', threw, false)
  check('clientPath 为空记录 warn', log.lines.warn.length, 1)
}

// ---- 卸载不覆盖别人改过的文件 ----

{
  const { path, modules } = fixture(BUNDLE)
  const dispose = installSingleCardPatch(modules, diagnostics())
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
  const dispose = installSingleCardPatch(modules, log, { retryMs: 5, timeoutMs: 500 })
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
    dispose = installSingleCardPatch(modules, log, { retryMs: 5, timeoutMs: 20 })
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
