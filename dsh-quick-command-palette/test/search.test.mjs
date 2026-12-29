/**
 * 搜索：查询词归一化 / 切词、字段匹配打分、模糊（子序列）匹配与过滤后的行顺序、查询词存储。
 *
 * 纯逻辑，不需要 DOM 与 React。中文、英文、面板 id、模型 id 与角标都走同一份规则。
 *
 * 运行：`node test/search.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  createQueryStore,
  escapeAction,
  filterRows,
  matchScore,
  normalizeQuery,
  queryTerms,
  rowScore,
  searchFields,
  subsequenceScore,
} from '../src/search.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 一份覆盖三类行的候选（顺序就是菜单里的顺序：模型 → 操作 → 入口）。 */
const ROWS = [
  { key: JSON.stringify(['deepseek', 'deepseek-chat', '']), title: 'DeepSeek Chat', subtitle: 'DeepSeek', badges: ['模型'] },
  { key: JSON.stringify(['opencode-go', 'deepseek-v4.1-flash', 'high']), title: 'DeepSeek V4.1 Flash', subtitle: 'OpenCode Go · High', badges: ['模型'] },
  { key: 'action:worktree', title: '新建工作树', subtitle: '已关闭', badges: ['操作'] },
  { key: 'action:team', title: '团队协作', subtitle: '已开启', badges: ['操作'] },
  { key: 'panel:plugins', title: '插件', subtitle: 'plugins', badges: ['入口'] },
  { key: 'panel:schedules', title: '自动化任务', subtitle: 'schedules', badges: ['入口'] },
  { key: 'panel:proxy', title: '分流路由', subtitle: 'proxy', badges: ['入口'] },
]

/** 一条入口行（字段里带面板 id 与「入口」角标）。 */
const PANEL_ROW = ROWS.find((row) => row.key === 'panel:plugins')

/** 过滤后的标题列表。 */
function titles(query) {
  return filterRows(ROWS, query).map((row) => row.title)
}

console.log('--- S① 查询词归一化与切词 ---')
{
  check('大小写归一', normalizeQuery('DeepSeek'), 'deepseek')
  check('压掉连续空白与首尾空白', normalizeQuery('  deep   seek  '), 'deep seek')
  check('全角空格也当空白', normalizeQuery('\u3000deep\u3000seek\u3000'), 'deep seek')
  check('只有空白时是空串', normalizeQuery(' \u3000 '), '')
  check('空查询没有词', queryTerms(''), [])
  check('空白查询没有词', queryTerms('  '), [])
  check('英文按空格切词', queryTerms('deep  chat'), ['deep', 'chat'])
  check('中文查询是一个词', queryTerms('插件'), ['插件'])
  check('中英混写可以切词', queryTerms('插件 plugins'), ['插件', 'plugins'])
}

console.log('--- S② 字段匹配打分:整词 > 前缀 > 子串 > 子序列 ---')
{
  const exact = matchScore('chat', 'chat')
  const prefix = matchScore('deepseek chat', 'deepseek')
  const substring = matchScore('deepseek chat', 'seek')
  const fuzzy = matchScore('deepseek chat', 'dsc')
  check('整词相等分最高', exact > prefix, true)
  check('前缀高于子串', prefix > substring, true)
  check('子串高于子序列', substring > fuzzy, true)
  check('子序列也命中', fuzzy > 0, true)
  check('没出现过的字符不命中', matchScore('deepseek chat', 'xyz'), -1)
  check('词首的命中再加分', matchScore('deepseek chat', 'chat') > matchScore('deepseek chat', 'hat'), true)
  check('子序列要按顺序', subsequenceScore('deepseek chat', 'hcat'), -1)
  check('子序列连续片段更长时得分更高', subsequenceScore('deepseek chat', 'dsk') > subsequenceScore('deepseek chat', 'dsc'), true)
}

console.log('--- S③ 一行参与匹配的字段:标题、副标题、key 与角标 ---')
{
  check('字段都归一成小写', searchFields({ key: 'panel:Plugins', title: '插件', subtitle: 'plugins', badges: ['入口'] }), ['插件', 'plugins', 'panel:plugins', '入口'])
  check('没有角标时只有三段', searchFields({ key: 'action:team', title: '团队协作', subtitle: '已开启' }).length, 3)
  check('一个词命中任一字段就算', rowScore(PANEL_ROW, ['plugins']) > 0, true)
  check('所有词都要命中', rowScore(PANEL_ROW, ['插件', 'proxy']), -1)
  check('空词表得 0', rowScore(PANEL_ROW, []), 0)
}

console.log('--- S④ 过滤:中英文、面板 id、模型 id 与角标 ---')
{
  check('中文按标题命中', titles('插件'), ['插件'])
  check('中文部分词也命中', titles('自动化'), ['自动化任务'])
  check('英文按面板 id 命中', titles('plugins'), ['插件'])
  check('大小写不敏感', titles('PROXY'), ['分流路由'])
  check('按副标题 / 模型 id 命中', titles('v4.1'), ['DeepSeek V4.1 Flash'])
  check('按 provider 命中', titles('opencode'), ['DeepSeek V4.1 Flash'])
  check('按子序列命中', titles('dsc'), ['DeepSeek Chat'])
  check('按角标分类命中', titles('操作'), ['新建工作树', '团队协作'])
  check('按角标分类命中入口', titles('入口'), ['插件', '自动化任务', '分流路由'])
  check('按角标分类命中模型', titles('模型'), ['DeepSeek Chat', 'DeepSeek V4.1 Flash'])
  check('多个词必须都命中', titles('deepseek chat'), ['DeepSeek Chat'])
  check('有一个词不命中就整行不出现', titles('deepseek proxy'), [])
  check('中文 + 英文分属不同字段', titles('插件 plugins'), ['插件'])
  check('没有任何命中', titles('zzzz'), [])
  check('过滤保持原顺序', titles('入口'), ROWS.filter((row) => (row.badges ?? []).includes('入口')).map((row) => row.title))
}

console.log('--- S⑤ 空查询原样返回（调用方据此跳过重投影） ---')
{
  checkTrue('空串返回同一个数组', filterRows(ROWS, '') === ROWS)
  checkTrue('只有空白也返回同一个数组', filterRows(ROWS, ' \u3000 ') === ROWS)
  check('空查询不丢行', filterRows(ROWS, '').length, ROWS.length)
}

console.log('--- S⑥ 查询词存储:变化才通知、clear 后为空 ---')
{
  const store = createQueryStore()
  let notified = 0
  const off = store.subscribe(() => { notified += 1 })
  check('初始为空', store.getSnapshot(), '')
  store.set('插件')
  check('换值通知一次', [notified, store.getSnapshot()], [1, '插件'])
  store.set('插件')
  check('同值不重复通知', notified, 1)
  store.set('插件 p')
  check('再换一次再通知', [notified, store.getSnapshot()], [2, '插件 p'])
  store.clear()
  check('clear 清空并通知', [notified, store.getSnapshot()], [3, ''])
  store.clear()
  check('已经是空时 clear 不通知', notified, 3)
  off()
  store.set('x')
  check('退订后不再通知', notified, 3)
}

console.log('--- S⑦ Esc 的去向:先清筛选,再退回 / 关闭 ---')
{
  check('有筛选词时只清筛选', escapeAction('插件'), 'clear-filter')
  check('第二步有筛选词也是先清筛选', escapeAction('high', { canBack: true }), 'clear-filter')
  check('没有筛选词时关闭', escapeAction(''), 'close')
  check('只有空白也算没有筛选词', escapeAction(' \u3000 ', { canBack: true }), 'back')
  check('第二步没有筛选词时退回上一步', escapeAction('', { canBack: true }), 'back')
}

finish()
