/**
 * Redis 键空间视图：SCAN 浏览键、按类型查看 / 编辑值、TTL / 重命名 / 删除，
 * 以及底部命令台。
 *
 * 所有写操作走 `redisWrite`，需要连接开启「允许写操作」；执行前用
 * {@link ConfirmDialog} 展示将要执行的命令，服务端拒绝时按 `WRITES_DISABLED` 提示。
 */

import React from 'react'
import type { RedisCommandResult, RedisKeyInfo, RedisValue } from '../protocol.ts'
import { ApiError, isConfirmationRequired, runConfirmed } from './api.ts'
import { redisWriteNeedsTicket } from './confirm-text.ts'
import type { ViewProps } from './types.ts'
import type { Translate } from './format.ts'
import { formatDuration, formatTtl, formatValue } from './format.ts'
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  Icon,
  Input,
  Loading,
  Select,
  TextArea,
  errorText,
} from './ui.tsx'

/** SCAN 单次请求的 COUNT。 */
const SCAN_COUNT = 100

/** Redis 库编号选项：0–15。 */
const DATABASE_OPTIONS: { value: string; label: string }[] = Array.from(
  { length: 16 },
  (_, index) => ({ value: String(index), label: String(index) }),
)

/** 列表 push 方向选项。 */
const LIST_SIDE_OPTIONS: { value: string; label: string }[] = [
  { value: 'right', label: 'RPUSH' },
  { value: 'left', label: 'LPUSH' },
]

/** 单元格省略样式。 */
const CLIP: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
}

/** 列表行：下标 / 值 / 操作。 */
const INDEX_ROW: React.CSSProperties = { gridTemplateColumns: '56px 1fr max-content' }

/** zset 行：成员 / 分数 / 操作。 */
const ZSET_ROW: React.CSSProperties = { gridTemplateColumns: '1fr 120px max-content' }

/** stream 行：id / 字段。 */
const STREAM_ROW: React.CSSProperties = { gridTemplateColumns: '180px 1fr' }

/** 命令台容器。 */
const COMMAND_PANEL: React.CSSProperties = {
  flex: 'none',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '8px 10px',
  borderTop: '0.5px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.1))',
  maxHeight: '42%',
  overflow: 'auto',
}

/** 待确认的一次写操作。 */
interface PendingWrite {
  title: string
  message: string
  confirmLabel: string
  danger: boolean
  run: () => void
}

/** 把文本压成确认提示里的短文本。 */
function shorten(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 取哈希字段对（值来自 host，形状不可信时安全降级为空）。 */
function hashFields(value: unknown): Array<[string, string]> {
  const raw = (value as { fields?: unknown } | null | undefined)?.fields
  if (!Array.isArray(raw)) return []
  const fields: Array<[string, string]> = []
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) continue
    fields.push([String(item[0] ?? ''), String(item[1] ?? '')])
  }
  return fields
}

/** 取列表元素。 */
function listItems(value: unknown): string[] {
  const raw = (value as { items?: unknown } | null | undefined)?.items
  return Array.isArray(raw) ? raw.map(item => String(item ?? '')) : []
}

/** 取集合成员。 */
function setMembers(value: unknown): string[] {
  const raw = (value as { members?: unknown } | null | undefined)?.members
  return Array.isArray(raw) ? raw.map(item => String(item ?? '')) : []
}

/** 取有序集合成员。 */
function zsetMembers(value: unknown): Array<{ member: string; score: number }> {
  const raw = (value as { members?: unknown } | null | undefined)?.members
  if (!Array.isArray(raw)) return []
  const members: Array<{ member: string; score: number }> = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as { member?: unknown; score?: unknown }
    members.push({
      member: String(record.member ?? ''),
      score: typeof record.score === 'number' ? record.score : Number(record.score ?? 0),
    })
  }
  return members
}

/** 取 stream 条目。 */
function streamEntries(value: unknown): Array<{ id: string; fields: string[] }> {
  const raw = (value as { entries?: unknown } | null | undefined)?.entries
  if (!Array.isArray(raw)) return []
  const entries: Array<{ id: string; fields: string[] }> = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as { id?: unknown; fields?: unknown }
    entries.push({
      id: String(record.id ?? ''),
      fields: Array.isArray(record.fields) ? record.fields.map(field => String(field ?? '')) : [],
    })
  }
  return entries
}

/** stream 字段数组（字段 / 值交替）转对象。 */
function streamFieldsObject(fields: readonly string[]): Record<string, string> {
  const record: Record<string, string> = {}
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const field = fields[index]
    const fieldValue = fields[index + 1]
    if (field !== undefined && fieldValue !== undefined) record[field] = fieldValue
  }
  return record
}

/** stream 字段数组转单行 JSON。 */
function streamFieldsJson(fields: readonly string[]): string {
  return JSON.stringify(streamFieldsObject(fields))
}

/** 命令类别的徽标文案。 */
function commandClassLabel(commandClass: RedisCommandResult['class'], t: Translate): string {
  if (commandClass === 'read') return t('commandRead')
  if (commandClass === 'write') return t('commandWrite')
  return t('commandDangerous')
}

/** 命令回复的 JSON 文本；无法序列化时回落到字符串。 */
function replyText(reply: unknown): string {
  try {
    return JSON.stringify(reply ?? null, null, 2)
  } catch {
    return String(reply)
  }
}

/** Redis 键空间视图。 */
export function RedisView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast } = props
  const writesAllowed = props.connection?.allowWrites === true

  const [database, setDatabase] = React.useState(tab.database ?? '0')
  const [pattern, setPattern] = React.useState('*')
  const [keys, setKeys] = React.useState<RedisKeyInfo[]>([])
  const [cursor, setCursor] = React.useState('0')
  const [scanning, setScanning] = React.useState(false)
  const [keysError, setKeysError] = React.useState<unknown>(null)
  const [keyFilter, setKeyFilter] = React.useState('')
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [value, setValue] = React.useState<RedisValue | null>(null)
  const [valueLoading, setValueLoading] = React.useState(false)
  const [valueError, setValueError] = React.useState<unknown>(null)
  const [stringDraft, setStringDraft] = React.useState('')
  const [hashFieldName, setHashFieldName] = React.useState('')
  const [hashFieldValue, setHashFieldValue] = React.useState('')
  const [listPushValue, setListPushValue] = React.useState('')
  const [listSide, setListSide] = React.useState('right')
  const [listIndex, setListIndex] = React.useState('')
  const [listSetValue, setListSetValue] = React.useState('')
  const [setMemberInput, setSetMemberInput] = React.useState('')
  const [zsetMemberInput, setZsetMemberInput] = React.useState('')
  const [zsetScoreInput, setZsetScoreInput] = React.useState('')
  const [ttlInput, setTtlInput] = React.useState('')
  const [renameInput, setRenameInput] = React.useState('')
  const [writing, setWriting] = React.useState(false)
  const [pending, setPending] = React.useState<PendingWrite | null>(null)
  const [commandText, setCommandText] = React.useState('')
  const [commandResult, setCommandResult] = React.useState<{ command: string; result: RedisCommandResult } | null>(null)
  const [commandError, setCommandError] = React.useState<unknown>(null)
  const [commandBusy, setCommandBusy] = React.useState(false)
  const [commandApproval, setCommandApproval] = React.useState<{ command: string } | null>(null)
  const scanSeq = React.useRef(0)
  const valueSeq = React.useRef(0)
  const scanAbort = React.useRef<AbortController | null>(null)
  const valueAbort = React.useRef<AbortController | null>(null)

  /** 写操作失败的统一提示：写开关关闭时引导用户去打开。 */
  const reportWriteError = (writeError: unknown): void => {
    if (writeError instanceof ApiError && writeError.code === 'WRITES_DISABLED') {
      onToast('error', `${t('readonlyConnection')}：${t('allowWritesHint')}`)
      return
    }
    onToast('error', errorText(writeError))
  }

  /** 读取单个键的值；以序号丢弃过期响应。 */
  const loadValue = async (key: string): Promise<void> => {
    const seq = valueSeq.current + 1
    valueSeq.current = seq
    valueAbort.current?.abort()
    const controller = new AbortController()
    valueAbort.current = controller
    setValueLoading(true)
    setValueError(null)
    try {
      const next = await api.redisValue({ connectionId: tab.connectionId, database, key }, { signal: controller.signal })
      if (valueSeq.current !== seq) return
      setValue(next)
      setStringDraft(
        next.type === 'string' && next.value !== null && next.value !== undefined ? String(next.value) : '',
      )
      setTtlInput(next.ttlMs > 0 ? String(next.ttlMs) : '')
      setKeys(previous => previous.map(item => (
        item.key === key ? { ...item, type: next.type, ttlMs: next.ttlMs } : item
      )))
    } catch (loadError) {
      if (valueSeq.current !== seq) return
      if (loadError instanceof Error && loadError.name === 'AbortError') return
      setValueError(loadError)
    } finally {
      if (valueSeq.current === seq) setValueLoading(false)
    }
  }

  /** SCAN 键：reset 覆盖列表，more 追加下一页。 */
  const scanKeys = async (
    targetDatabase: string,
    mode: 'reset' | 'more',
    targetPattern: string = pattern,
  ): Promise<void> => {
    if (mode === 'more' && cursor === '0') return
    const seq = scanSeq.current + 1
    scanSeq.current = seq
    scanAbort.current?.abort()
    const controller = new AbortController()
    scanAbort.current = controller
    setScanning(true)
    setKeysError(null)
    try {
      const response = await api.redisKeys({
        connectionId: tab.connectionId,
        database: targetDatabase,
        pattern: targetPattern,
        cursor: mode === 'reset' ? '0' : cursor,
        count: SCAN_COUNT,
      }, { signal: controller.signal })
      if (scanSeq.current !== seq) return
      setKeys(previous => {
        if (mode === 'reset') return response.keys
        const merged = [...previous]
        const seen = new Set(merged.map(item => item.key))
        for (const item of response.keys) {
          if (seen.has(item.key)) continue
          seen.add(item.key)
          merged.push(item)
        }
        return merged
      })
      setCursor(response.cursor)
    } catch (scanError) {
      if (scanSeq.current !== seq) return
      if (scanError instanceof Error && scanError.name === 'AbortError') return
      setKeysError(scanError)
    } finally {
      if (scanSeq.current === seq) setScanning(false)
    }
  }

  /** 选中一个键并读取它的值。 */
  const selectKey = (key: string): void => {
    setSelectedKey(key)
    setValue(null)
    setValueError(null)
    setStringDraft('')
    setHashFieldName('')
    setHashFieldValue('')
    setListPushValue('')
    setListIndex('')
    setListSetValue('')
    setSetMemberInput('')
    setZsetMemberInput('')
    setZsetScoreInput('')
    setTtlInput('')
    setRenameInput('')
    void loadValue(key)
  }

  /** 切换库编号：清空已加载的键并重新 SCAN。 */
  const changeDatabase = (next: string): void => {
    setDatabase(next)
    setCursor('0')
    setKeys([])
    setSelectedKey(null)
    setValue(null)
    setValueError(null)
    setKeysError(null)
    scanSeq.current += 1
    valueSeq.current += 1
    scanAbort.current?.abort()
    valueAbort.current?.abort()
    void scanKeys(next, 'reset')
  }

  /**
   * 执行一次结构化写操作，成功后提示命令。
   *
   * 删除键 / 重命名键属于不可逆操作（契约 B）：用户在确认框点过确认后，
   * 先按 `redis-write` 签票据，再带 ticket 执行；其余结构化写保持原路径。
   */
  const write = async (body: Record<string, unknown>): Promise<boolean> => {
    setWriting(true)
    try {
      const requestBody = { connectionId: tab.connectionId, database, ...body }
      const response = redisWriteNeedsTicket(body.op)
        ? await runConfirmed(
          () => api.issueConfirmation(requestBody, { kind: 'redis-write' }),
          ticket => api.redisWrite({ ...requestBody, ticket }),
        )
        : await api.redisWrite(requestBody)
      onToast('ok', response.command)
      return true
    } catch (writeError) {
      reportWriteError(writeError)
      return false
    } finally {
      setWriting(false)
    }
  }

  /** 弹出确认框（消息里给出将要执行的命令）。 */
  const confirmWrite = (
    preview: string,
    run: () => void,
    options?: { title?: string; danger?: boolean; confirmLabel?: string },
  ): void => {
    setPending({
      title: options?.title ?? t('confirmDangerTitle'),
      message: preview,
      confirmLabel: options?.confirmLabel ?? t('execute'),
      danger: options?.danger === true,
      run,
    })
  }

  /** 保存 string 值。 */
  const saveString = (): void => {
    const key = selectedKey
    if (key === null) return
    const next = stringDraft
    confirmWrite(`SET ${key} ${shorten(next)}`, () => {
      void (async () => {
        if (await write({ op: 'set', key, value: next })) await loadValue(key)
      })()
    })
  }

  /** 新增 hash 字段。 */
  const addHashField = (): void => {
    const key = selectedKey
    if (key === null) return
    const field = hashFieldName.trim()
    const fieldValue = hashFieldValue
    if (field === '' || fieldValue === '') {
      onToast('error', t('required'))
      return
    }
    confirmWrite(`HSET ${key} ${shorten(field)} ${shorten(fieldValue)}`, () => {
      void (async () => {
        if (await write({ op: 'hashSet', key, field, value: fieldValue })) {
          setHashFieldName('')
          setHashFieldValue('')
          await loadValue(key)
        }
      })()
    })
  }

  /** 删除 hash 字段。 */
  const removeHashField = (field: string): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(`HDEL ${key} ${shorten(field)}`, () => {
      void (async () => {
        if (await write({ op: 'hashDel', key, field })) await loadValue(key)
      })()
    })
  }

  /** 向左 / 右 push 一个列表元素。 */
  const pushListItem = (): void => {
    const key = selectedKey
    if (key === null) return
    const item = listPushValue
    if (item === '') {
      onToast('error', t('required'))
      return
    }
    const side = listSide === 'left' ? 'left' : 'right'
    confirmWrite(`${side === 'left' ? 'LPUSH' : 'RPUSH'} ${key} ${shorten(item)}`, () => {
      void (async () => {
        if (await write({ op: 'listPush', key, value: item, side })) {
          setListPushValue('')
          await loadValue(key)
        }
      })()
    })
  }

  /** 按下标 LSET。 */
  const setListItem = (): void => {
    const key = selectedKey
    if (key === null) return
    const index = Number.parseInt(listIndex, 10)
    const item = listSetValue
    if (!Number.isInteger(index) || index < 0) {
      onToast('error', `${t('required')}: ${t('position')}`)
      return
    }
    if (item === '') {
      onToast('error', t('required'))
      return
    }
    confirmWrite(`LSET ${key} ${index} ${shorten(item)}`, () => {
      void (async () => {
        if (await write({ op: 'listSet', key, index, value: item })) await loadValue(key)
      })()
    })
  }

  /** 删除列表里的一个元素：`LREM count 1` 只删第一个匹配项，不会删光重复值。 */
  const removeListItem = (index: number, item: string): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(`${t('listRemoveOneHint')}\nLREM ${key} 1 ${shorten(item)}`, () => {
      void (async () => {
        if (await write({ op: 'listRemove', key, value: item, count: 1 })) await loadValue(key)
      })()
    }, { title: t('removeMember'), danger: true, confirmLabel: t('delete') })
  }

  /** 添加 set 成员。 */
  const addSetMember = (): void => {
    const key = selectedKey
    if (key === null) return
    const member = setMemberInput.trim()
    if (member === '') {
      onToast('error', t('required'))
      return
    }
    confirmWrite(`SADD ${key} ${shorten(member)}`, () => {
      void (async () => {
        if (await write({ op: 'setAdd', key, value: member })) {
          setSetMemberInput('')
          await loadValue(key)
        }
      })()
    })
  }

  /** 删除 set 成员。 */
  const removeSetMember = (member: string): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(`SREM ${key} ${shorten(member)}`, () => {
      void (async () => {
        if (await write({ op: 'setRemove', key, value: member })) await loadValue(key)
      })()
    })
  }

  /** 添加 zset 成员。 */
  const addZsetMember = (): void => {
    const key = selectedKey
    if (key === null) return
    const member = zsetMemberInput.trim()
    const score = Number(zsetScoreInput)
    if (member === '') {
      onToast('error', t('required'))
      return
    }
    if (!Number.isFinite(score)) {
      onToast('error', `${t('required')}: score`)
      return
    }
    confirmWrite(`ZADD ${key} ${score} ${shorten(member)}`, () => {
      void (async () => {
        if (await write({ op: 'zsetAdd', key, value: member, score })) {
          setZsetMemberInput('')
          setZsetScoreInput('')
          await loadValue(key)
        }
      })()
    })
  }

  /** 删除 zset 成员。 */
  const removeZsetMember = (member: string): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(`ZREM ${key} ${shorten(member)}`, () => {
      void (async () => {
        if (await write({ op: 'zsetRemove', key, value: member })) await loadValue(key)
      })()
    })
  }

  /** 修改过期时间（毫秒）。 */
  const applyTtl = (): void => {
    const key = selectedKey
    if (key === null) return
    const ttlMs = Number.parseInt(ttlInput, 10)
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      onToast('error', `${t('required')}: ${t('ttlMs')}`)
      return
    }
    confirmWrite(`PEXPIRE ${key} ${ttlMs}`, () => {
      void (async () => {
        if (await write({ op: 'expire', key, ttlMs })) await loadValue(key)
      })()
    })
  }

  /** 取消过期。 */
  const persistCurrent = (): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(`PERSIST ${key}`, () => {
      void (async () => {
        if (await write({ op: 'persist', key })) await loadValue(key)
      })()
    })
  }

  /** 重命名键。 */
  const renameCurrent = (): void => {
    const key = selectedKey
    if (key === null) return
    const next = renameInput.trim()
    if (next === '') {
      onToast('error', t('required'))
      return
    }
    confirmWrite(`RENAME ${key} ${shorten(next)}`, () => {
      void (async () => {
        if (await write({ op: 'rename', key, newKey: next })) {
          setKeys(previous => previous.map(item => (item.key === key ? { ...item, key: next } : item)))
          setSelectedKey(next)
          setRenameInput('')
          await loadValue(next)
        }
      })()
    })
  }

  /** 删除键：危险操作，必须二次确认。 */
  const deleteCurrent = (): void => {
    const key = selectedKey
    if (key === null) return
    confirmWrite(t('confirmDeleteKey', { key }), () => {
      void (async () => {
        if (await write({ op: 'del', key })) {
          valueSeq.current += 1
          setKeys(previous => previous.filter(item => item.key !== key))
          setSelectedKey(null)
          setValue(null)
          setValueError(null)
        }
      })()
    }, { title: t('deleteKey'), danger: true, confirmLabel: t('delete') })
  }

  /**
   * 执行命令台里的一条命令。
   *
   * 两阶段确认（契约 B）：先发不带票据的请求；服务端返回需要确认（旧口径
   * `APPROVAL_REQUIRED` 或新口径 `CONFIRM_REQUIRED` 等）时弹确认框。用户确认后
   * 先向 `/confirm/issue` 签票据，再带 `ticket` 执行；`CONFIRM_REQUIRED` 自动补签一次。
   */
  const runCommand = async (options: { command?: string; confirmed?: boolean } = {}): Promise<void> => {
    const command = (options.command ?? commandText).trim()
    if (command === '') {
      onToast('error', t('required'))
      return
    }
    setCommandBusy(true)
    setCommandError(null)
    try {
      const body: Record<string, unknown> = {
        connectionId: tab.connectionId,
        database,
        command,
      }
      const response = options.confirmed === true
        ? await runConfirmed(
          () => api.issueConfirmation(body, { kind: 'redis-command' }),
          ticket => api.redisCommand({ connectionId: tab.connectionId, database, command, ticket }),
        )
        : await api.redisCommand({ connectionId: tab.connectionId, database, command })
      setCommandResult({ command: response.command, result: response.result })
      onToast('ok', response.command)
    } catch (commandFailure) {
      if (options.confirmed !== true && isConfirmationRequired(commandFailure)) {
        setCommandResult(null)
        setCommandError(null)
        setCommandApproval({ command })
        return
      }
      setCommandResult(null)
      setCommandError(commandFailure)
      if (commandFailure instanceof ApiError && commandFailure.code === 'WRITES_DISABLED') {
        onToast('error', `${t('readonlyConnection')}：${t('allowWritesHint')}`)
      } else {
        onToast('error', errorText(commandFailure))
      }
    } finally {
      setCommandBusy(false)
    }
  }

  React.useEffect(() => {
    const initialDatabase = tab.database ?? '0'
    setDatabase(initialDatabase)
    setPattern('*')
    setCursor('0')
    setKeys([])
    setSelectedKey(null)
    setValue(null)
    setValueError(null)
    setKeysError(null)
    setKeyFilter('')
    scanSeq.current += 1
    valueSeq.current += 1
    scanAbort.current?.abort()
    valueAbort.current?.abort()
    void scanKeys(initialDatabase, 'reset', '*')
    // 只在切换到另一个 Redis 标签时重置；scanKeys 使用显式参数，不依赖状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  React.useEffect(() => () => {
    scanAbort.current?.abort()
    valueAbort.current?.abort()
  }, [])

  /** 按键名过滤已加载的键。 */
  const visibleKeys = React.useMemo(() => {
    const needle = keyFilter.trim().toLowerCase()
    if (needle === '') return keys
    return keys.filter(item => item.key.toLowerCase().includes(needle))
  }, [keyFilter, keys])

  /** 按类型渲染值区域。 */
  const renderValueBody = (current: RedisValue): React.ReactElement => {
    if (current.type === 'none') {
      return <EmptyState title={t('noRows')} hint={t('refresh')} />
    }

    if (current.type === 'string') {
      const text = current.value === null || current.value === undefined ? '' : String(current.value)
      const editable = writesAllowed && !current.truncated
      return (
        <>
          {editable ? (
            <Field label={t('redisValue')} htmlFor="dbc-redis-string" hint={current.truncated ? t('truncated') : undefined}>
              <TextArea
                id="dbc-redis-string"
                mono
                rows={10}
                value={stringDraft}
                spellCheck={false}
                onChange={event => setStringDraft(event.target.value)}
              />
            </Field>
          ) : (
            <pre className="dbc-code-block">{text}</pre>
          )}
          <div className="dbc-form-actions">
            <Button variant="primary" size="small" loading={writing} disabled={!editable} onClick={saveString}>
              <Icon name="check" />{t('save')}
            </Button>
            {writesAllowed ? null : <span className="dbc-hint">{t('allowWritesHint')}</span>}
          </div>
        </>
      )
    }

    if (current.type === 'hash') {
      const fields = hashFields(current.value)
      return (
        <>
          <div className="dbc-members">
            <div className="dbc-member-row dbc-member-row--header">
              <span>{t('hashFields')}</span>
              <span>{t('redisValue')}</span>
              <span />
            </div>
            {fields.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
            {fields.map(([field, fieldValue]) => (
              <div className="dbc-member-row" key={field}>
                <span className="dbc-mono" style={CLIP} title={field}>{field}</span>
                <span className="dbc-mono" style={CLIP} title={fieldValue}>{fieldValue}</span>
                <Button
                  size="small"
                  variant="danger"
                  disabled={!writesAllowed || writing}
                  ariaLabel={t('removeMember')}
                  onClick={() => removeHashField(field)}
                ><Icon name="trash" size={12} /></Button>
              </div>
            ))}
          </div>
          <div className="dbc-form-actions">
            <Input
              value={hashFieldName}
              placeholder={t('hashFields')}
              aria-label={t('hashFields')}
              style={{ width: 160 }}
              onChange={event => setHashFieldName(event.target.value)}
            />
            <Input
              value={hashFieldValue}
              placeholder={t('redisValue')}
              aria-label={t('redisValue')}
              style={{ flex: 1, minWidth: 120 }}
              onChange={event => setHashFieldValue(event.target.value)}
            />
            <Button size="small" disabled={!writesAllowed || writing} onClick={addHashField}>
              <Icon name="plus" />{t('addMember')}
            </Button>
          </div>
        </>
      )
    }

    if (current.type === 'list') {
      const items = listItems(current.value)
      return (
        <>
          <div className="dbc-members">
            <div className="dbc-member-row dbc-member-row--header" style={INDEX_ROW}>
              <span>{t('position')}</span>
              <span>{t('listItems')}</span>
              <span />
            </div>
            {items.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
            {items.map((item, index) => (
              <div className="dbc-member-row" key={`${index}:${item}`} style={INDEX_ROW}>
                <span className="dbc-mono dbc-muted">{index}</span>
                <span className="dbc-mono" style={CLIP} title={item}>{item}</span>
                <Button
                  size="small"
                  variant="danger"
                  disabled={!writesAllowed || writing}
                  ariaLabel={t('removeMember')}
                  onClick={() => removeListItem(index, item)}
                ><Icon name="trash" size={12} /></Button>
              </div>
            ))}
          </div>
          <div className="dbc-form-actions">
            <Select
              aria-label={t('addMember')}
              value={listSide}
              options={LIST_SIDE_OPTIONS}
              onChange={event => setListSide(event.target.value)}
            />
            <Input
              value={listPushValue}
              placeholder={t('redisValue')}
              aria-label={t('redisValue')}
              style={{ flex: 1, minWidth: 120 }}
              onChange={event => setListPushValue(event.target.value)}
            />
            <Button size="small" disabled={!writesAllowed || writing} onClick={pushListItem}>
              <Icon name="plus" />{t('addMember')}
            </Button>
          </div>
          <div className="dbc-form-actions">
            <Input
              type="number"
              min={0}
              value={listIndex}
              placeholder={t('position')}
              aria-label={t('position')}
              style={{ width: 100 }}
              onChange={event => setListIndex(event.target.value)}
            />
            <Input
              value={listSetValue}
              placeholder={t('redisValue')}
              aria-label={t('redisValue')}
              style={{ flex: 1, minWidth: 120 }}
              onChange={event => setListSetValue(event.target.value)}
            />
            <Button size="small" disabled={!writesAllowed || writing} onClick={setListItem}>LSET</Button>
          </div>
        </>
      )
    }

    if (current.type === 'set') {
      const members = setMembers(current.value)
      return (
        <>
          <div className="dbc-members">
            <div className="dbc-member-row dbc-member-row--header">
              <span>{t('setMembers')}</span>
              <span />
              <span />
            </div>
            {members.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
            {members.map(member => (
              <div className="dbc-member-row" key={member}>
                <span className="dbc-mono" style={CLIP} title={member}>{member}</span>
                <span />
                <Button
                  size="small"
                  variant="danger"
                  disabled={!writesAllowed || writing}
                  ariaLabel={t('removeMember')}
                  onClick={() => removeSetMember(member)}
                ><Icon name="trash" size={12} /></Button>
              </div>
            ))}
          </div>
          <div className="dbc-form-actions">
            <Input
              value={setMemberInput}
              placeholder={t('setMembers')}
              aria-label={t('setMembers')}
              style={{ flex: 1, minWidth: 120 }}
              onChange={event => setSetMemberInput(event.target.value)}
            />
            <Button size="small" disabled={!writesAllowed || writing} onClick={addSetMember}>
              <Icon name="plus" />{t('addMember')}
            </Button>
          </div>
        </>
      )
    }

    if (current.type === 'zset') {
      const members = zsetMembers(current.value)
      return (
        <>
          <div className="dbc-members">
            <div className="dbc-member-row dbc-member-row--header" style={ZSET_ROW}>
              <span>{t('zsetMembers')}</span>
              <span>{t('value')}</span>
              <span />
            </div>
            {members.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
            {members.map(item => (
              <div className="dbc-member-row" key={item.member} style={ZSET_ROW}>
                <span className="dbc-mono" style={CLIP} title={item.member}>{item.member}</span>
                <span className="dbc-mono">{formatValue(item.score, t)}</span>
                <Button
                  size="small"
                  variant="danger"
                  disabled={!writesAllowed || writing}
                  ariaLabel={t('removeMember')}
                  onClick={() => removeZsetMember(item.member)}
                ><Icon name="trash" size={12} /></Button>
              </div>
            ))}
          </div>
          <div className="dbc-form-actions">
            <Input
              value={zsetMemberInput}
              placeholder={t('zsetMembers')}
              aria-label={t('zsetMembers')}
              style={{ flex: 1, minWidth: 120 }}
              onChange={event => setZsetMemberInput(event.target.value)}
            />
            <Input
              type="number"
              step="any"
              value={zsetScoreInput}
              placeholder={t('value')}
              aria-label={t('value')}
              style={{ width: 100 }}
              onChange={event => setZsetScoreInput(event.target.value)}
            />
            <Button size="small" disabled={!writesAllowed || writing} onClick={addZsetMember}>
              <Icon name="plus" />{t('addMember')}
            </Button>
          </div>
        </>
      )
    }

    if (current.type === 'stream') {
      const entries = streamEntries(current.value)
      return (
        <div className="dbc-members">
          <div className="dbc-member-row dbc-member-row--header" style={STREAM_ROW}>
            <span>id</span>
            <span>{t('streamEntries')}</span>
          </div>
          {entries.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
          {entries.map(entry => (
            <div className="dbc-member-row" key={entry.id} style={STREAM_ROW}>
              <span className="dbc-mono" style={CLIP} title={entry.id}>{entry.id}</span>
              <span className="dbc-mono" style={CLIP} title={streamFieldsJson(entry.fields)}>
                {formatValue(streamFieldsObject(entry.fields), t)}
              </span>
            </div>
          ))}
        </div>
      )
    }

    return <EmptyState title={t('unsupported')} hint={current.type} />
  }

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <span className="dbc-muted">{t('redisDatabase')}</span>
        <Select
          aria-label={t('redisDatabase')}
          value={database}
          options={DATABASE_OPTIONS}
          onChange={event => changeDatabase(event.target.value)}
        />
        <Input
          className="dbc-mono"
          value={pattern}
          spellCheck={false}
          placeholder={t('pattern')}
          title={t('pattern')}
          aria-label={t('pattern')}
          style={{ width: 180 }}
          onChange={event => setPattern(event.target.value)}
        />
        <Button loading={scanning} onClick={() => { void scanKeys(database, 'reset') }}>
          <Icon name="refresh" />{t('scan')}
        </Button>
        <span className="dbc-toolbar-spacer" />
        {writesAllowed ? null : <Badge tone="warn">{t('readonlyConnection')}</Badge>}
        <Badge>{t('keys')} {keys.length}</Badge>
      </div>

      <div className="dbc-redis-layout">
        <div className="dbc-redis-keys">
          <div style={{ padding: '6px 8px', flex: 'none' }}>
            <Input
              value={keyFilter}
              placeholder={t('searchTables')}
              title={t('searchTables')}
              aria-label={t('searchTables')}
              style={{ width: '100%', boxSizing: 'border-box' }}
              onChange={event => setKeyFilter(event.target.value)}
            />
          </div>
          {keysError === null ? null : (
            <ErrorBanner
              error={keysError}
              retryLabel={t('retry')}
              onRetry={() => { void scanKeys(database, 'reset') }}
            />
          )}
          {scanning && keys.length === 0 ? <Loading label={t('loading')} /> : null}
          {scanning || keys.length > 0 ? (
            <div className="dbc-list" style={{ flex: 1, padding: '0 6px 6px' }}>
              {visibleKeys.map(item => (
                <div
                  key={item.key}
                  className={`dbc-list-row${item.key === selectedKey ? ' dbc-list-row--active' : ''}`}
                  title={item.key}
                  onClick={() => selectKey(item.key)}
                >
                  <span className="dbc-mono" style={{ ...CLIP, flex: 1 }}>{item.key}</span>
                  <Badge>{item.type}</Badge>
                  <span className="dbc-tree-meta">{formatTtl(item.ttlMs, t)}</span>
                </div>
              ))}
              {visibleKeys.length === 0 ? <p className="dbc-hint" style={{ padding: '4px 8px' }}>{t('noRows')}</p> : null}
            </div>
          ) : keysError === null ? (
            <EmptyState title={t('noRows')} hint={t('pattern')} />
          ) : null}
          <div className="dbc-footer" style={{ flex: 'none' }}>
            <span>{t('keys')} {keys.length}</span>
            <span className="dbc-grow" />
            {cursor !== '0' ? (
              <Button size="small" loading={scanning} onClick={() => { void scanKeys(database, 'more') }}>
                {t('scanMore')}
              </Button>
            ) : null}
          </div>
        </div>

        <div className="dbc-redis-detail">
          {selectedKey === null ? (
            <EmptyState title={t('noSelection')} hint={t('keys')} />
          ) : value === null ? (
            valueError === null ? <Loading label={t('loading')} /> : (
              <ErrorBanner
                error={valueError}
                retryLabel={t('retry')}
                onRetry={() => { void loadValue(selectedKey) }}
              />
            )
          ) : (
            <>
              <div className="dbc-toolbar">
                <strong className="dbc-mono" style={{ wordBreak: 'break-all' }}>{value.key}</strong>
                <Badge>{value.type}</Badge>
                <Badge>{t('ttl')} {formatTtl(value.ttlMs, t)}</Badge>
                <Badge>{t('total', { total: value.length })}</Badge>
                {value.truncated ? <Badge tone="warn">{t('truncated')}</Badge> : null}
                <span className="dbc-toolbar-spacer" />
                <Button size="small" loading={valueLoading} onClick={() => { void loadValue(value.key) }}>
                  <Icon name="refresh" />{t('refresh')}
                </Button>
                <Button size="small" variant="danger" disabled={!writesAllowed || writing} onClick={deleteCurrent}>
                  <Icon name="trash" />{t('deleteKey')}
                </Button>
              </div>
              <div className="dbc-detail" style={{ flex: 1, minHeight: 0 }}>
                {valueError === null ? null : <ErrorBanner error={valueError} />}
                <div className="dbc-kv" style={{ flexWrap: 'wrap', gap: 6 }}>
                  <span className="dbc-muted">{t('editTtl')}</span>
                  <Input
                    type="number"
                    min={1}
                    value={ttlInput}
                    placeholder={t('ttlMs')}
                    title={t('ttlMs')}
                    aria-label={t('ttlMs')}
                    style={{ width: 120 }}
                    onChange={event => setTtlInput(event.target.value)}
                  />
                  <Button size="small" disabled={!writesAllowed || writing} onClick={applyTtl}>{t('apply')}</Button>
                  <Button size="small" disabled={!writesAllowed || writing} onClick={persistCurrent}>{t('persistKey')}</Button>
                  <span className="dbc-muted" style={{ marginLeft: 8 }}>{t('renameKey')}</span>
                  <Input
                    value={renameInput}
                    placeholder={t('newKeyName')}
                    title={t('newKeyName')}
                    aria-label={t('newKeyName')}
                    style={{ width: 160 }}
                    onChange={event => setRenameInput(event.target.value)}
                  />
                  <Button size="small" disabled={!writesAllowed || writing} onClick={renameCurrent}>{t('apply')}</Button>
                </div>
                {writesAllowed ? null : (
                  <span className="dbc-hint">{t('readonlyConnection')}：{t('allowWritesHint')}</span>
                )}
                {renderValueBody(value)}
              </div>
            </>
          )}
        </div>
      </div>

      <div style={COMMAND_PANEL}>
        <div className="dbc-toolbar" style={{ padding: 0, border: 'none' }}>
          <strong>{t('command')}</strong>
          <span className="dbc-toolbar-spacer" />
          {commandResult === null ? null : (
            <>
              <Badge tone={commandResult.result.class === 'dangerous' ? 'error' : commandResult.result.class === 'write' ? 'warn' : 'default'}>
                {commandClassLabel(commandResult.result.class, t)}
              </Badge>
              <span className="dbc-muted">{formatDuration(commandResult.result.durationMs, t)}</span>
            </>
          )}
          <Button variant="primary" loading={commandBusy} onClick={() => { void runCommand() }}>
            <Icon name="play" />{t('execute')}
          </Button>
        </div>
        <TextArea
          mono
          rows={2}
          value={commandText}
          spellCheck={false}
          placeholder={t('commandPlaceholder')}
          aria-label={t('command')}
          onChange={event => setCommandText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void runCommand()
            }
          }}
        />
        {commandError === null ? null : <ErrorBanner error={commandError} />}
        {commandResult === null ? null : (
          <>
            <div className="dbc-kv">
              <span className="dbc-muted">{t('reply')}</span>
              <span className="dbc-mono" style={CLIP} title={commandResult.command}>{commandResult.command}</span>
            </div>
            <pre className="dbc-code-block" style={{ maxHeight: 160 }}>{replyText(commandResult.result.reply)}</pre>
          </>
        )}
      </div>

      {pending === null ? null : (
        <ConfirmDialog
          title={pending.title}
          message={pending.message}
          confirmLabel={pending.confirmLabel}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger={pending.danger}
          Portal={props.Portal}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const task = pending
            setPending(null)
            task.run()
          }}
        />
      )}

      {commandApproval === null ? null : (
        <ConfirmDialog
          title={t('confirmDangerTitle')}
          message={`${t('commandApprovalHint')}\n\n${t('command')}: ${shorten(commandApproval.command, 500)}\n${t('commandClass')}: ${t('commandDangerous')}`}
          confirmLabel={t('execute')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setCommandApproval(null)}
          onConfirm={() => {
            const command = commandApproval.command
            setCommandApproval(null)
            void runCommand({ command, confirmed: true })
          }}
        />
      )}
    </div>
  )
}
