/**
 * B-3 回归：导入错误截断的客户端契约与展示口径。
 *
 * 契约（`src/protocol.ts` 的 `ImportResult`，`src/client/api.ts` 直接复用）：
 * - 宿主最多下发 `LIMITS.importErrorPreview`（100）条逐行错误；
 * - `errorsTruncated:true` 表示宿主侧还有未下发的错误；
 * - `errorCount` 是包含未下发部分的全部错误条数，缺省时才退化为 `errors.length`。
 *
 * 界面口径（`src/client/import-error-text.ts` + `DataView.tsx`）：
 * - 只逐行渲染前 `IMPORT_DISPLAY_ERRORS`（50）条；
 * - 有隐藏条目时必须渲染「另有 N 条错误未显示（共 M 条）」，M 是权威总数；
 * - 没有隐藏条目时不渲染提示，也不能把 `errorsTruncated:false` 当成「没有隐藏项」
 *   （宿主下发 100 条、界面只渲染 50 条时，界面侧同样有隐藏项）。
 *
 * `.tsx` 无法在 Node 里直接 import：组件相关用例按「源码结构 + 同一路径的纯函数
 * 行为」成对断言，不依赖 DOM，也不只 grep 一行字。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { API_MESSAGES, createDataApi } from '../src/client/api.ts'
import {
  IMPORT_DISPLAY_ERRORS,
  importErrorsNotice,
  summarizeImportErrors,
} from '../src/client/import-error-text.ts'
import { EN, ZH } from '../src/client/locale.ts'

const PROTOCOL_SOURCE = readFileSync(new URL('../src/protocol.ts', import.meta.url), 'utf8')
const API_SOURCE = readFileSync(new URL('../src/client/api.ts', import.meta.url), 'utf8')
const DATA_VIEW_SOURCE = readFileSync(new URL('../src/client/DataView.tsx', import.meta.url), 'utf8')

/** 词条函数：用真实词条渲染，缺键时回退到 key。 */
function translator(dictionary) {
  return (key, params = {}) => String(dictionary[key] ?? key)
    .replaceAll(/\{(\w+)\}/g, (_, name) => String(params[name] ?? `{${name}}`))
}

const zh = translator(ZH)
const en = translator(EN)

/** 构造 n 条逐行错误（行号从 1 开始）。 */
function errorRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    row: index + 1,
    message: `bad row ${index + 1}`,
  }))
}

/** 一份「宿主最多下发 100 条 + errorCount 120」的截断结果。 */
function truncatedResult() {
  return {
    columns: ['id'],
    total: 200,
    inserted: 80,
    errors: errorRows(100),
    errorCount: 120,
    errorsTruncated: true,
  }
}

/**
 * 按 `DataView.tsx` 的 apply 路径重放渲染决策：
 * 统计 → 按 `summary.shown` 截取逐行错误 → 生成提示 → 决定 banner 是否出现。
 *
 * 源码结构断言保证 DataView 调用的正是这套函数与字段，这里断言的是同一输入下
 * 界面应当得到的可见结果（展示条数 / 提示文案 / banner 显隐）。
 */
function renderLikeDataView(result, savedErrors = [], t = zh) {
  const summary = summarizeImportErrors(result)
  const shown = (result.errors ?? []).slice(0, summary.shown)
  const notice = importErrorsNotice(t, result)
  return {
    summary,
    shown,
    notice,
    bannerVisible: savedErrors.length > 0 || notice !== null,
  }
}

/** 取文本里占位符名字（排序后便于比较）。 */
function placeholders(text) {
  return [...String(text).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
}

/** 只保留需要断言的字段，避免把无关字段带进快照。 */
function pickSummary(result) {
  const { shown, hidden, total } = summarizeImportErrors(result)
  return { shown, hidden, total }
}

describe('B-3：protocol / api 的 ImportResult 契约', () => {
  it('protocol.ts 定义同一份 ImportResult，宿主侧字段可选且语义齐全', () => {
    const block = /export interface ImportResult \{([\s\S]*?)\n\}/.exec(PROTOCOL_SOURCE)?.[1]
    assert.ok(block !== undefined, '缺少 protocol.ts 的 ImportResult 定义')
    assert.match(block, /columns: string\[\]/)
    assert.match(block, /total: number/)
    assert.match(block, /errors\?: ImportRowError\[\]/)
    assert.match(block, /errorsTruncated\?: true/)
    assert.match(block, /errorCount\?: number/)
  })

  it('client/api.ts 复用 protocol.ts 的 ImportResult，不另写镜像接口', () => {
    assert.match(
      API_SOURCE,
      /import type \{[\s\S]*?\bImportResult\b[\s\S]*?\} from '\.\.\/protocol\.ts'/,
      'api.ts 没有从 protocol.ts 引入 ImportResult',
    )
    assert.match(API_SOURCE, /export type ImportResponse = ImportResult/)
    assert.doesNotMatch(API_SOURCE, /interface ImportResponse\b/)
    assert.doesNotMatch(API_SOURCE, /errorsTruncated\?:|errorCount\?:/)
    assert.match(API_SOURCE, /importRows\(input: Record<string, unknown>, options\?: RequestOptions\): Promise<ImportResponse>/)
  })

  it('api.importRows 原样透传 errorCount / errorsTruncated（端点、方法、请求体不变）', async () => {
    const payload = {
      ok: true,
      columns: ['id'],
      total: 200,
      inserted: 80,
      errors: errorRows(100),
      errorCount: 120,
      errorsTruncated: true,
    }
    const calls = []
    const api = createDataApi(async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 200, json: async () => payload }
    }, API_MESSAGES.zh)

    const result = await api.importRows({
      connectionId: 'c1',
      table: 't',
      format: 'csv',
      text: 'id\n1\n',
      dryRun: false,
    })

    assert.deepEqual(result, payload)
    assert.equal(result.errorCount, 120)
    assert.equal(result.errorsTruncated, true)
    assert.equal(result.errors.length, 100)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, '/db-connections-api/import')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      connectionId: 'c1',
      table: 't',
      format: 'csv',
      text: 'id\n1\n',
      dryRun: false,
    })
  })
})

describe('B-3：截断统计与「另有 N 条」文案', () => {
  it('界面默认只渲染 50 条，宿主最多下发 100 条', () => {
    assert.equal(IMPORT_DISPLAY_ERRORS, 50)
    assert.ok(IMPORT_DISPLAY_ERRORS < 100, '界面渲染上限必须小于宿主下发上限，否则没有隐藏项')
  })

  it('errorsTruncated:true + errorCount:120：展示 50 条、隐藏 70 条、总数 120', () => {
    const result = truncatedResult()
    assert.deepEqual(pickSummary(result), { shown: 50, hidden: 70, total: 120 })

    const rendered = renderLikeDataView(result)
    assert.equal(rendered.shown.length, 50)
    assert.deepEqual(rendered.shown[49], { row: 50, message: 'bad row 50' })
    assert.notEqual(rendered.notice, null)
    assert.match(rendered.notice, /另有 70 条错误未显示/)
    assert.match(rendered.notice, /共 120 条/)
    assert.match(rendered.notice, /120/)
    assert.doesNotMatch(rendered.notice, /\{\w+\}/)
    assert.equal(rendered.bannerVisible, true)

    const enNotice = importErrorsNotice(en, result)
    assert.match(enNotice, /70 more error\(s\) not shown/)
    assert.match(enNotice, /120 total/)
  })

  it('自定义展示上限生效；上限为 0 时全部算隐藏，非法上限退回默认 50', () => {
    const result = truncatedResult()
    assert.deepEqual(summarizeImportErrors(result, 20), { shown: 20, hidden: 100, total: 120 })
    assert.match(importErrorsNotice(zh, result, 20), /另有 100 条错误未显示（共 120 条）/)

    assert.deepEqual(summarizeImportErrors(result, 0), { shown: 0, hidden: 120, total: 120 })
    assert.match(importErrorsNotice(zh, result, 0), /另有 120 条错误未显示（共 120 条）/)

    for (const invalid of [-1, 2.5, Number.NaN, '50', null]) {
      assert.deepEqual(
        summarizeImportErrors(result, invalid),
        { shown: 50, hidden: 70, total: 120 },
        `非法展示上限 ${String(invalid)} 应退回默认值`,
      )
    }
  })

  it('未截断且没有隐藏项：返回 null，界面不渲染提示', () => {
    const result = {
      columns: ['id'],
      total: 3,
      inserted: 2,
      errors: errorRows(3),
      errorCount: 3,
    }
    assert.deepEqual(pickSummary(result), { shown: 3, hidden: 0, total: 3 })
    assert.equal(importErrorsNotice(zh, result), null)
    assert.equal(importErrorsNotice(en, result), null)
    assert.equal(renderLikeDataView(result).notice, null)
    assert.equal(renderLikeDataView(result).bannerVisible, false)
    assert.equal(renderLikeDataView(result).shown.length, 3)
  })

  it('errorsTruncated:false 不能阻止界面提示：宿主下发 100 条、界面仍隐藏 50 条', () => {
    const base = {
      columns: ['id'],
      total: 200,
      inserted: 80,
      errors: errorRows(100),
      errorCount: 100,
    }
    assert.deepEqual(pickSummary({ ...base, errorsTruncated: false }), { shown: 50, hidden: 50, total: 100 })
    assert.deepEqual(pickSummary(base), { shown: 50, hidden: 50, total: 100 })
    assert.match(importErrorsNotice(zh, { ...base, errorsTruncated: false }), /另有 50 条错误未显示（共 100 条）/)
  })

  it('errorCount 缺失：以已下发条数为总数（总数 - 已展示数）', () => {
    assert.deepEqual(pickSummary({ errors: errorRows(60) }), { shown: 50, hidden: 10, total: 60 })
    assert.match(importErrorsNotice(zh, { errors: errorRows(60) }), /另有 10 条错误未显示（共 60 条）/)

    assert.deepEqual(pickSummary({ errors: errorRows(120) }), { shown: 50, hidden: 70, total: 120 })
    assert.match(importErrorsNotice(en, { errors: errorRows(120) }), /70 more error\(s\) not shown \(of 120 total\)/)
  })

  it('errorCount 非数字 / 负数 / NaN / 非整数 / Infinity：一律退回已下发条数', () => {
    for (const invalid of ['120', -3, Number.NaN, 2.5, Number.POSITIVE_INFINITY, null, {}]) {
      const result = { errors: errorRows(60), errorCount: invalid }
      assert.deepEqual(
        pickSummary(result),
        { shown: 50, hidden: 10, total: 60 },
        `非法 errorCount ${String(invalid)} 应退回 errors.length`,
      )
    }
  })

  it('errorCount:0：没有错误时不提示；比已下发明细还小时以明细条数为下界', () => {
    const empty = { columns: ['id'], total: 0, inserted: 0 }
    assert.deepEqual(pickSummary({ ...empty, errorCount: 0 }), { shown: 0, hidden: 0, total: 0 })
    assert.equal(importErrorsNotice(zh, { ...empty, errorCount: 0 }), null)

    // 契约上不该出现「errorCount 比 errors 还少」，但真出现时不能把已拿到的错误算丢。
    assert.deepEqual(pickSummary({ errors: errorRows(5), errorCount: 0 }), { shown: 5, hidden: 0, total: 5 })
    assert.equal(importErrorsNotice(zh, { errors: errorRows(5), errorCount: 0 }), null)

    assert.deepEqual(pickSummary({ errors: errorRows(60), errorCount: 0 }), { shown: 50, hidden: 10, total: 60 })
    assert.match(importErrorsNotice(zh, { errors: errorRows(60), errorCount: 0 }), /另有 10 条错误未显示（共 60 条）/)
  })

  it('errors 缺失 / 非数组时仍按 errorCount 统计隐藏条数，不抛错', () => {
    for (const errors of [undefined, null, 'oops', {}]) {
      assert.deepEqual(summarizeImportErrors({ errors }), { shown: 0, hidden: 0, total: 0 })
      assert.equal(importErrorsNotice(zh, { errors }), null)
      assert.deepEqual(summarizeImportErrors({ errors, errorCount: 5 }), { shown: 0, hidden: 5, total: 5 })
      assert.match(importErrorsNotice(zh, { errors, errorCount: 5 }), /另有 5 条错误未显示（共 5 条）/)
    }
  })

  it('统计不改写入参：同一个结果对象可被模板与提示重复消费', () => {
    const result = truncatedResult()
    const snapshot = structuredClone(result)
    const first = summarizeImportErrors(result)
    const second = summarizeImportErrors(result)
    assert.deepEqual(first, second)
    assert.deepEqual(result, snapshot)
    assert.equal(importErrorsNotice(zh, result), importErrorsNotice(zh, result))
  })
})

describe('B-3：中英词条与 DataView 渲染路径', () => {
  it('importErrorsMore 中英占位符集合完全一致，且都包含 {count} / {total}', () => {
    for (const [name, dictionary] of [['ZH', ZH], ['EN', EN]]) {
      const text = dictionary.importErrorsMore
      assert.equal(typeof text, 'string', `${name}.importErrorsMore 不是字符串`)
      assert.notEqual(text, '', `${name}.importErrorsMore 为空`)
      assert.deepEqual(placeholders(text), ['count', 'total'], `${name}.importErrorsMore 占位符不一致`)
      assert.match(text, /\{count\}/)
      assert.match(text, /\{total\}/)
    }
    assert.deepEqual(placeholders(ZH.importErrorsMore), placeholders(EN.importErrorsMore))
  })

  it('提示文案用真实中英词条渲染，参数全部被替换', () => {
    const result = truncatedResult()
    assert.equal(importErrorsNotice(zh, result), '另有 70 条错误未显示（共 120 条）')
    assert.equal(importErrorsNotice(en, result), '70 more error(s) not shown (of 120 total)')
    for (const notice of [importErrorsNotice(zh, result), importErrorsNotice(en, result)]) {
      assert.doesNotMatch(notice, /\{\w+\}/)
      assert.match(notice, /70/)
      assert.match(notice, /120/)
    }
  })

  it('DataView 调用统计 / 文案纯函数，按 summary.shown 截取，不再硬编码 slice(0,50)', () => {
    assert.match(
      DATA_VIEW_SOURCE,
      /import \{ importErrorsNotice, summarizeImportErrors \} from '\.\/import-error-text\.ts'/,
    )

    const applyStart = DATA_VIEW_SOURCE.indexOf('const applied = await api.importRows')
    const applyEnd = DATA_VIEW_SOURCE.indexOf('setDialog(null)', applyStart)
    assert.notEqual(applyStart, -1, 'DataView 未找到 apply 回调')
    assert.ok(applyEnd > applyStart, 'DataView 未找到 apply 回调结束位置')
    const applyBlock = DATA_VIEW_SOURCE.slice(applyStart, applyEnd)

    assert.match(applyBlock, /const summary = summarizeImportErrors\(applied\)/)
    assert.match(applyBlock, /\(applied\.errors \?\? \[\]\)\.slice\(0, summary\.shown\)/)
    assert.match(applyBlock, /setSaveErrors\(/)
    assert.match(applyBlock, /setImportNotice\(importErrorsNotice\(t, applied\)\)/)
    assert.ok(
      applyBlock.indexOf('summarizeImportErrors(applied)') < applyBlock.indexOf('.slice(0, summary.shown)'),
      '必须先统计再截取',
    )

    assert.match(DATA_VIEW_SOURCE, /saveErrors\.length === 0 && importNotice === null/)
    assert.match(DATA_VIEW_SOURCE, /\{importNotice === null \? null : <div>\{importNotice\}<\/div>\}/)
    assert.doesNotMatch(DATA_VIEW_SOURCE, /slice\(\s*0\s*,\s*50\s*\)/)
    assert.doesNotMatch(
      DATA_VIEW_SOURCE,
      /['"`][^'"`\n]*另有/,
      'DataView 不应硬编码中文提示（注释除外），文案应走 locale',
    )
  })

  it('同一路径的可见结果：截断显示提示、未截断不显示、保存错误与提示可同时存在', () => {
    const truncated = truncatedResult()
    const rendered = renderLikeDataView(truncated)
    assert.equal(rendered.shown.length, 50)
    assert.equal(rendered.notice, '另有 70 条错误未显示（共 120 条）')
    assert.equal(rendered.bannerVisible, true)

    const clean = { columns: ['id'], total: 2, inserted: 2, errors: [], errorCount: 0 }
    assert.equal(renderLikeDataView(clean).bannerVisible, false)

    // 行错误与导入提示共用同一个 banner：两者互不吞掉。
    const withSavedErrors = renderLikeDataView(clean, [{ label: '第 1 行', message: 'x' }])
    assert.equal(withSavedErrors.bannerVisible, true)
    assert.equal(withSavedErrors.notice, null)

    const both = renderLikeDataView(truncated, [{ label: '第 1 行', message: 'x' }])
    assert.equal(both.bannerVisible, true)
    assert.equal(both.notice, '另有 70 条错误未显示（共 120 条）')
  })
})
