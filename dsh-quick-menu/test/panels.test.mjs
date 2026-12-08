/**
 * 左侧栏入口的纯投影：`panel:` key 的解码、入口行的标题 / 副标题 / 角标，以及计数。
 *
 * 运行：`node test/panels.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  PANEL_ROW_PREFIX,
  isPanelRow,
  panelOfKey,
  panelRowCount,
  panelRows,
} from '../src/panels.ts'
import { check, checkTrue, finish } from './helpers.mjs'

/** 一份「两个入口、当前在 proxy」的投影。 */
function entries() {
  return [
    { id: 'plugins', label: '插件', order: 0 },
    { id: 'proxy', label: '分流路由', order: 30 },
  ]
}

console.log('--- P① key 前缀与入口判定 ---')
{
  check('前缀', PANEL_ROW_PREFIX, 'panel:')
  check('解出面板 id', panelOfKey('panel:plugins'), 'plugins')
  check('普通模型 key 不是入口', panelOfKey('["deepseek","deepseek-chat",""]'), null)
  check('操作 key 不是入口', panelOfKey('action:team'), null)
  checkTrue('入口行', isPanelRow({ key: 'panel:proxy', title: '分流路由', subtitle: 'proxy' }))
  check('模型行不是入口', isPanelRow({ key: '["deepseek","deepseek-chat",""]', title: 'm', subtitle: 'p' }), false)
}

console.log('--- P② 入口 → 菜单行:顺序、副标题与角标 ---')
{
  const rows = panelRows(entries(), 'proxy')
  check('顺序照抄调用方', rows.map((row) => row.key), ['panel:plugins', 'panel:proxy'])
  check('标题是注册项的名字', rows.map((row) => row.title), ['插件', '分流路由'])
  check('副标题是面板 id', rows.map((row) => row.subtitle), ['plugins', 'proxy'])
  check('行类型是入口', rows.map((row) => row.kind), ['panel', 'panel'])
  check('普通入口只有「入口」角标', rows[0].badges, ['入口'])
  check('当前面板多一枚「当前面板」角标', rows[1].badges, ['入口', '当前面板'])
  check('不用模型的「当前」标记', rows.map((row) => row.current), [undefined, undefined])

  check('停在对话主视图时没有当前角标', panelRows(entries(), null).map((row) => row.badges), [['入口'], ['入口']])
  check('空输入投影成空列表', panelRows([], 'plugins'), [])
  check('入口计数', panelRowCount(rows), 2)
  check('混合候选里只数入口', panelRowCount([
    ...rows,
    { key: 'action:team', title: '团队协作', subtitle: '已关闭' },
    { key: '["deepseek","deepseek-chat",""]', title: 'm', subtitle: 'p' },
  ]), 2)
  check('没有入口时计数为 0', panelRowCount([{ key: 'action:team', title: '团队协作', subtitle: '已关闭' }]), 0)
}

console.log('--- P③ 文案面可替换（locale 缺席 / 英文） ---')
{
  const rows = panelRows(entries(), 'proxy', { panelBadge: 'Entry', panelCurrent: 'Current panel' })
  check('角标走给定文案', rows.map((row) => row.badges), [['Entry'], ['Entry', 'Current panel']])
}

finish()
