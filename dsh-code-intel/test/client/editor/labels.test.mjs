/**
 * 搜索面板词条与 labels 比较测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { labelsEqual, searchPhrasesFromLabels } from '../../../src/client/editor/labels.ts'

const phrases = {
  Find: '查找',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  matchCase: '区分大小写',
  regexp: '正则',
  byWord: '全词匹配',
  close: '关闭',
  currentMatch: '当前匹配',
  onLine: '位于行',
}

const labels = {
  ariaLabel: '代码查看器',
  searchPhrases: phrases,
  definitionsTitle: '选择定义',
  noDefinitions: '未找到定义',
  definitionFailed: '定义请求失败',
  definitionsTruncated: '结果已截断',
  close: '关闭',
}

test('labels: 搜索面板短语键映射', () => {
  assert.deepEqual(searchPhrasesFromLabels(phrases), {
    Find: '查找',
    next: '下一个',
    previous: '上一个',
    all: '全部',
    'match case': '区分大小写',
    regexp: '正则',
    'by word': '全词匹配',
    close: '关闭',
    'current match': '当前匹配',
    'on line': '位于行',
  })
})

test('labels: 内容比较不因新对象误判', () => {
  assert.equal(labelsEqual(labels, labels), true)
  assert.equal(labelsEqual(labels, { ...labels, searchPhrases: { ...phrases } }), true)
  assert.equal(labelsEqual(labels, { ...labels, ariaLabel: 'other' }), false)
  assert.equal(labelsEqual(labels, { ...labels, close: 'x' }), false)
  assert.equal(labelsEqual(labels, { ...labels, searchPhrases: { ...phrases, regexp: 'x' } }), false)
})
