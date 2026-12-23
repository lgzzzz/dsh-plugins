/**
 * 流式封口组头的静态标题：复刻上游 `processTitle(summary, t)`，从 ui-conversation 分组快照的
 * `summary.counts` 生成静态摘要；任何缺失 / 异常返回 null。
 *
 * 只构造假 DOM、假 uiConversation（binding / snapshot / views.grouped('chat') / groupSource）
 * 与假 chat 翻译函数，不依赖上游运行时。
 */
import { createGroupTitleProvider, processTitle } from '../src/group-title.ts'
import { check, checkTrue, FakeElement, finish } from './helpers.mjs'

/** 与上游 `dsh-client-ui-chat/src/client/locale.ts` 一致的 chat 命名空间静态标题词条（zh）。 */
const zhDict = {
  'message.stepProcess.done.thinking': '已完成分析',
  'message.stepProcess.done.read': '已读取文件',
  'message.stepProcess.done.readImage': '已读取图片',
  'message.stepProcess.done.write': '已写入文件',
  'message.stepProcess.done.search': '已搜索代码',
  'message.stepProcess.done.edit': '修改了文件',
  'message.stepProcess.done.commands': '执行了命令',
  'message.stepProcess.done.code': '运行了代码',
  'message.stepProcess.joinTwo': '{first}并{second}',
  'message.stepProcess.comma': '，',
  'message.stepProcess.sharedPrefix': '已',
  'message.stepProcess.more': '{title}等',
}

const enDict = {
  'message.stepProcess.done.read': 'Read files',
  'message.stepProcess.done.edit': 'Edited files',
  'message.stepProcess.done.commands': 'Ran commands',
  'message.stepProcess.done.write': 'Wrote files',
  'message.stepProcess.joinTwo': '{first} and {second}',
  'message.stepProcess.comma': ', ',
  'message.stepProcess.sharedPrefix': '',
  'message.stepProcess.more': '{title} and more',
}

/** 假翻译函数：按 `{name}` 插值；未收录的键原样返回 key（同上游缺词条时的降级）。 */
function makeT(dict = zhDict) {
  return (key, params) => {
    let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key
    if (params !== undefined) {
      text = text.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? '' : String(params[name])))
    }
    return text
  }
}

/** 组根：`data-chat-group-key` 挂在组根上，`[data-conversation-session]` 是它的祖先。 */
function makeGroup({ groupKey = 'group:1', session = 's1' } = {}) {
  const app = new FakeElement('div')
  const sessionRoot = app.append(new FakeElement('div', session === null ? {} : { 'data-conversation-session': session }))
  const group = sessionRoot.append(new FakeElement('div', {
    'data-step-process': '',
    ...(groupKey === null ? {} : { 'data-chat-group-key': groupKey }),
  }))
  return group
}

/** 假 uiConversation：记录 binding / grouped / groupSource 调用，可按需返回数据或抛错。 */
function makeUiConversation({ data, throws = false, missingSource = false } = {}) {
  const calls = []
  return {
    calls,
    binding(sessionId) {
      calls.push(['binding', sessionId])
      if (throws) throw new Error('unknown session')
      return {
        snapshot: {
          getSnapshot() {
            calls.push(['snapshot'])
            return {
              views: {
                grouped(target) {
                  calls.push(['grouped', target])
                  return {
                    groupSource(key) {
                      calls.push(['groupSource', key])
                      if (missingSource) return undefined
                      return {
                        getSnapshot() {
                          calls.push(['groupSnapshot'])
                          return { data }
                        },
                      }
                    },
                  }
                },
              },
            }
          },
        },
      }
    },
  }
}

const zh = makeT()

console.log('--- G① processTitle 复刻上游：counts 0 / 1 / 2（共享前缀）/ 3 / >3 ---')
{
  check('空 counts → done.thinking', processTitle([], zh), '已完成分析')
  check('1 项', processTitle([{ kind: 'read', count: 2 }], zh), '已读取文件')
  check('2 项非共享前缀 → joinTwo', processTitle([{ kind: 'commands', count: 1 }, { kind: 'read', count: 1 }], zh), '执行了命令并已读取文件')
  check('2 项共享前缀（已）→ 第二项去前缀并小写', processTitle([{ kind: 'read', count: 1 }, { kind: 'readImage', count: 1 }], zh), '已读取文件并读取图片')
  check('3 项 → comma 拼接、第二项起首字母小写', processTitle([{ kind: 'read', count: 3 }, { kind: 'edit', count: 2 }, { kind: 'commands', count: 1 }], zh), '已读取文件，修改了文件，执行了命令')
  check('>3 项 → 只看前 3 项并套 more', processTitle([{ kind: 'read', count: 4 }, { kind: 'edit', count: 3 }, { kind: 'commands', count: 2 }, { kind: 'search', count: 1 }], zh), '已读取文件，修改了文件，执行了命令等')

  const en = makeT(enDict)
  check('英文第二项首字母小写', processTitle([{ kind: 'read', count: 1 }, { kind: 'commands', count: 1 }], en), 'Read files and ran commands')
  check('英文三项 comma 拼接', processTitle([{ kind: 'read', count: 1 }, { kind: 'edit', count: 1 }, { kind: 'commands', count: 1 }], en), 'Read files, edited files, ran commands')
  check('英文 >3 项 more 参数名 title', processTitle([{ kind: 'read', count: 1 }, { kind: 'edit', count: 1 }, { kind: 'commands', count: 1 }, { kind: 'write', count: 1 }], en), 'Read files, edited files, ran commands and more')
}

console.log('--- G② createGroupTitleProvider：按组 key / sessionId 从分组快照取 counts ---')
{
  const group = makeGroup({ groupKey: 'group:7', session: 's-abc' })
  const counts = [{ kind: 'commands', count: 2 }, { kind: 'read', count: 1 }]
  const ui = makeUiConversation({ data: { summary: { counts } } })
  const provider = createGroupTitleProvider(ui, makeT())
  check('标题来自 summary.counts', provider.titleFor(group), '执行了命令并已读取文件')
  checkTrue('binding 收到组所属 sessionId', ui.calls[0]?.[0] === 'binding' && ui.calls[0]?.[1] === 's-abc')
  checkTrue('views.grouped 目标为 chat', ui.calls.some((call) => call[0] === 'grouped' && call[1] === 'chat'))
  checkTrue('groupSource 用组根的 data-chat-group-key', ui.calls.some((call) => call[0] === 'groupSource' && call[1] === 'group:7'))

  // counts 为空数组：仍返回 done.thinking（不是 null）。
  const empty = createGroupTitleProvider(makeUiConversation({ data: { summary: { counts: [] } } }), makeT())
  check('counts 空数组 → done.thinking', empty.titleFor(makeGroup()), '已完成分析')

  // 缺词条的 kind 原样返回翻译 key（上游缺词条时的降级路径）。
  const unknown = createGroupTitleProvider(makeUiConversation({ data: { summary: { counts: [{ kind: 'unknownKind', count: 1 }] } } }), makeT())
  check('未知 kind 返回翻译 key（不抛错）', unknown.titleFor(makeGroup()), 'message.stepProcess.done.unknownKind')
}

console.log('--- G③ provider 缺失 / 异常一律返回 null ---')
{
  const withKey = makeUiConversation({ data: { summary: { counts: [{ kind: 'read', count: 1 }] } } })
  check('缺 data-chat-group-key → null', createGroupTitleProvider(withKey, zh).titleFor(makeGroup({ groupKey: null })), null)
  check('缺组 key 时不访问 uiConversation', withKey.calls.length, 0)

  const noSession = makeUiConversation({ data: { summary: { counts: [{ kind: 'read', count: 1 }] } } })
  check('缺 [data-conversation-session] 祖先 → null', createGroupTitleProvider(noSession, zh).titleFor(makeGroup({ session: null })), null)
  check('缺 session 时不访问 uiConversation', noSession.calls.length, 0)

  check('binding 抛错 → null', createGroupTitleProvider(makeUiConversation({ throws: true }), zh).titleFor(makeGroup()), null)
  check('缺 groupSource → null', createGroupTitleProvider(makeUiConversation({ missingSource: true }), zh).titleFor(makeGroup()), null)
  check('groupSource 快照 data 缺失 → null', createGroupTitleProvider(makeUiConversation({ data: undefined }), zh).titleFor(makeGroup()), null)
  check('缺 summary → null', createGroupTitleProvider(makeUiConversation({ data: {} }), zh).titleFor(makeGroup()), null)
  check('缺 counts → null', createGroupTitleProvider(makeUiConversation({ data: { summary: {} } }), zh).titleFor(makeGroup()), null)
  check('counts 不是数组 → null', createGroupTitleProvider(makeUiConversation({ data: { summary: { counts: 'bad' } } }), zh).titleFor(makeGroup()), null)
  check('counts 项缺 kind → null', createGroupTitleProvider(makeUiConversation({ data: { summary: { counts: [{ count: 1 }] } } }), zh).titleFor(makeGroup()), null)
  check('翻译函数抛错 → null', createGroupTitleProvider(makeUiConversation({ data: { summary: { counts: [{ kind: 'read', count: 1 }] } } }), () => { throw new Error('t boom') }).titleFor(makeGroup()), null)
  check('uiConversation 为空 → null', createGroupTitleProvider(null, zh).titleFor(makeGroup()), null)
}

finish()
