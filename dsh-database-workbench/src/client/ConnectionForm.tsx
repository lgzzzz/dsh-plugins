/** 新建 / 编辑连接对话框：字段随连接类型变化，支持测试连接与创建空 SQLite 库。 */

import React from 'react'
import type { ConnectionColor, ConnectionView, SslMode, TypeFields, TypeInfo } from '../protocol.ts'
import { ApiError, runConfirmed, type DataApi } from './api.ts'
import type { Translate } from './format.ts'
import {
  Button,
  ConfirmDialog,
  ErrorBanner,
  errorText,
  Field,
  Icon,
  Input,
  Modal,
  Select,
  TextArea,
  type PortalComponent,
} from './ui.tsx'

/** ConnectionForm 的 props。 */
interface ConnectionFormProps {
  mode: 'create' | 'edit'
  connection?: ConnectionView
  types: TypeInfo[]
  api: DataApi
  t: Translate
  onClose: () => void
  onSaved: (connection: ConnectionView, passwordCleared?: boolean) => void
  /** 可选：父级提供时用于测试 / 建库 / 保存的即时提示。 */
  onToast?: (kind: 'ok' | 'error' | 'info', text: string) => void
  Portal?: PortalComponent | null
}

/** 表单状态：数字与布尔值在提交前都是字符串 / 原始值，提交时由 payload 归一。 */
interface FormState {
  name: string
  type: string
  host: string
  port: string
  username: string
  password: string
  database: string
  schema: string
  sslMode: SslMode
  url: string
  notes: string
  color: ConnectionColor
  allowWrites: boolean
}

/** 类型目录缺失时的网络字段兜底。 */
const NETWORK_FIELDS: TypeFields = {
  host: true,
  port: true,
  username: true,
  password: true,
  database: true,
  schema: false,
  ssl: true,
  url: true,
}

/** 类型目录缺失时的文件字段兜底（SQLite）。 */
const FILE_FIELDS: TypeFields = {
  host: true,
  port: false,
  username: false,
  password: false,
  database: false,
  schema: false,
  ssl: false,
  url: false,
}

/** 服务端 `error.field` 能落到表单字段上的白名单。 */
const FORM_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'type',
  'host',
  'port',
  'username',
  'password',
  'database',
  'schema',
  'sslMode',
  'url',
  'notes',
  'allowWrites',
  'color',
])

/** 颜色选项：取值是配置标识，不翻译。 */
const COLOR_OPTIONS: { value: string; label: string }[] = [
  { value: 'default', label: 'default' },
  { value: 'blue', label: 'blue' },
  { value: 'green', label: 'green' },
  { value: 'amber', label: 'amber' },
  { value: 'red', label: 'red' },
  { value: 'purple', label: 'purple' },
]

/** SSL 选项：取值是协议术语，不翻译。 */
const SSL_OPTIONS: { value: string; label: string }[] = [
  { value: 'disable', label: 'disable' },
  { value: 'prefer', label: 'prefer' },
  { value: 'require', label: 'require' },
  { value: 'verify-full', label: 'verify-full' },
]

/** 表单初始值：编辑时取现成连接（密码永远留空，由用户决定是否重填）。 */
function initialForm(connection: ConnectionView | undefined, types: TypeInfo[]): FormState {
  return {
    name: connection?.name ?? '',
    type: connection?.type ?? types[0]?.key ?? 'mysql',
    host: connection?.host ?? '',
    port: connection?.port === undefined ? '' : String(connection.port),
    username: connection?.username ?? '',
    password: '',
    database: connection?.database ?? '',
    schema: connection?.schema ?? '',
    sslMode: connection?.sslMode ?? 'prefer',
    url: connection?.url ?? '',
    notes: connection?.notes ?? '',
    color: connection?.color ?? 'default',
    allowWrites: connection?.allowWrites ?? false,
  }
}

/** 新建 / 编辑连接对话框。 */
export function ConnectionForm(props: ConnectionFormProps): React.ReactElement {
  const { t } = props
  const [initial] = React.useState<FormState>(() => initialForm(props.connection, props.types))
  const [form, setForm] = React.useState<FormState>(initial)
  const [saving, setSaving] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [formError, setFormError] = React.useState<unknown>(null)
  const [testState, setTestState] = React.useState<{ ok: boolean; text: string } | null>(null)
  /** 密码框是否被用户动过：编辑态未动 = 保留原密码，动过再清空 = 传空串清除。 */
  const [passwordEdited, setPasswordEdited] = React.useState(false)
  /** 关闭表单前的未保存修改确认。 */
  const [confirmClose, setConfirmClose] = React.useState(false)
  /** 编辑态里服务端回显的 URL 是脱敏串：默认只读，点「重设 URL」后才允许重填。 */
  const originalUrl = props.mode === 'edit' ? props.connection?.url : undefined
  const [urlEditing, setUrlEditing] = React.useState(props.mode === 'create' || originalUrl === undefined)

  /** 父级未接轻提示时静默跳过（测试结果与保存结果另有就地展示 / 父级提示）。 */
  const notify = (kind: 'ok' | 'error' | 'info', text: string): void => {
    props.onToast?.(kind, text)
  }

  /** 表单是否被改动（密码单独用 passwordEdited 判断）。 */
  const dirty = passwordEdited || JSON.stringify(form) !== JSON.stringify(initial)

  /** 关闭前若存在未保存修改，先确认。 */
  const requestClose = (): void => {
    if (saving || testing || creating) return
    if (dirty) setConfirmClose(true)
    else props.onClose()
  }

  const typeInfo = props.types.find(entry => entry.key === form.type)
  const fileMode = typeInfo?.mode === 'file' || (typeInfo === undefined && form.type === 'sqlite')
  const fields = typeInfo?.fields ?? (fileMode ? FILE_FIELDS : NETWORK_FIELDS)
  const databaseKind = typeInfo?.databaseKind ?? 'name'
  // database 字段语义随类型变化：普通库名 / MongoDB 认证库 / Redis 库编号。
  // locale 没有「认证库」词条，用「数据库 · MongoDB」表达。
  const databaseLabel = databaseKind === 'index'
    ? t('redisDatabase')
    : databaseKind === 'auth'
      ? `${t('database')} · ${t('kindMongo')}`
      : t('database')
  const singleColumn = fileMode
  const gridClass = singleColumn ? 'dbc-form-grid dbc-form-grid--single' : 'dbc-form-grid'
  const span = singleColumn !== true

  /** 更新表单并清掉该字段的错误与上一次测试结果。 */
  const update = (patch: Partial<FormState>): void => {
    setForm(previous => ({ ...previous, ...patch }))
    setFormError(null)
    setTestState(null)
    setFieldErrors(previous => {
      const keys = Object.keys(patch)
      if (keys.every(key => previous[key] === undefined)) return previous
      const next = { ...previous }
      for (const key of keys) delete next[key]
      return next
    })
  }

  /** 切换连接类型：网络与文件模式互切时清掉不适用的连接字段。 */
  const changeType = (nextType: string): void => {
    const nextInfo = props.types.find(entry => entry.key === nextType)
    const nextFile = nextInfo?.mode === 'file' || (nextInfo === undefined && nextType === 'sqlite')
    update(nextFile === fileMode
      ? { type: nextType }
      : {
        type: nextType,
        host: '',
        port: '',
        username: '',
        password: '',
        database: '',
        schema: '',
        sslMode: 'prefer',
        url: '',
      })
  }

  /** 组装提交体：只带类型适用的字段，且不出现 `undefined`。 */
  const buildPayload = (): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      name: form.name,
      type: form.type,
      notes: form.notes,
      allowWrites: form.allowWrites,
      color: form.color,
    }
    if (fields.host) payload.host = form.host
    if (fields.port) payload.port = form.port.trim()
    if (fields.username) payload.username = form.username
    // 编辑态密码留空表示不修改：不带该字段（服务端 patch 只有收到空串才清除）。
    if (fields.password && (props.mode === 'create' || form.password !== '' || passwordEdited)) {
      payload.password = form.password
    }
    if (fields.database) payload.database = form.database
    if (fields.schema) payload.schema = form.schema
    if (fields.ssl) payload.sslMode = form.sslMode
    if (fields.url) {
      // 脱敏串（`***:***`）永远不能当凭据提交：编辑态要么保持只读、不带该字段，要么重设后重填。
      if (form.url.includes('***:***')) throw new Error(t('maskedUrlError'))
      if (urlEditing || props.mode === 'create') payload.url = form.url
    }
    return payload
  }

  /** 把服务端字段错误落到对应输入框；返回是否已落位。 */
  const markFieldError = (error: unknown): boolean => {
    if (!(error instanceof ApiError) || error.field === undefined) return false
    const field = error.field
    if (!FORM_FIELDS.has(field)) return false
    const message = errorText(error)
    setFieldErrors(previous => ({ ...previous, [field]: message }))
    return true
  }

  /** 测试连接：始终用当前表单值构造 profile，编辑态的字段改动也会被测试到。 */
  const handleTest = async (): Promise<void> => {
    if (testing) return
    setTesting(true)
    setFieldErrors({})
    setFormError(null)
    setTestState(null)
    try {
      const response = await props.api.test({ profile: buildPayload() })
      const result = response.result
      const text = `${t('testSuccess')} · ${t('serverVersion')} ${result.serverVersion} · ${t('latency')} ${result.latencyMs} ms`
      setTestState({ ok: true, text })
      notify('ok', t('testSuccess'))
    } catch (error) {
      // 客户端拿不到已保存的密码 / 脱敏 URL，未重填时测试只能按当前表单连接；失败文案里说明原因。
      const savedSecretUntested = props.mode === 'edit'
        && !passwordEdited
        && form.password === ''
        && (props.connection?.hasPassword === true || (!urlEditing && originalUrl !== undefined))
      const text = savedSecretUntested ? `${errorText(error)} · ${t('testSavedPasswordHint')}` : errorText(error)
      setTestState({ ok: false, text })
      markFieldError(error)
      notify('error', text)
    } finally {
      setTesting(false)
    }
  }

  /** 创建空的 SQLite 文件；成功后把规范化后的绝对路径写回文件路径字段。 */
  const handleCreateSqlite = async (): Promise<void> => {
    const path = form.host.trim()
    if (path === '' || creating) return
    setCreating(true)
    setFormError(null)
    try {
      const result = await props.api.sqliteCreate(path)
      update({ host: result.path })
      const text = `${t('sqlitePath')}: ${result.path}`
      // 父级可能没有接轻提示，至少把建库结果就地留在表单里。
      setTestState({ ok: true, text })
      notify('ok', text)
    } catch (error) {
      setFormError(error)
      notify('error', errorText(error))
    } finally {
      setCreating(false)
    }
  }

  /** 保存：新建走 create，编辑走 update；密码只在用户改过时提交。 */
  const handleSave = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    setFieldErrors({})
    setFormError(null)
    try {
      const payload = buildPayload()
      let saved: ConnectionView | undefined
      let passwordCleared = false
      if (props.mode === 'create') {
        const body = { action: 'create', profile: payload }
        // 契约 B：新建时直接打开「允许写操作」也要票据（kind config）。
        const response = payload.allowWrites === true
          ? await runConfirmed(
            () => props.api.issueConfirmation(body, { kind: 'config' }),
            ticket => props.api.action({ ...body, ticket }),
          )
          : await props.api.action(body)
        saved = response.connection
      } else {
        const original = props.connection
        if (original === undefined) throw new Error(t('loadFailed'))
        // 契约 B：写开关任一方向变化都要票据；从关闭改成打开还要求 confirmName 逐字相等。
        const elevation = original.allowWrites !== true && payload.allowWrites === true
        const body: Record<string, unknown> = {
          action: 'update',
          id: original.id,
          patch: payload,
          ...(elevation ? { confirmName: original.name } : {}),
        }
        const response = original.allowWrites !== payload.allowWrites
          ? await runConfirmed(
            () => props.api.issueConfirmation(body, { kind: 'config' }),
            ticket => props.api.action({ ...body, ticket }),
          )
          : await props.api.action(body)
        saved = response.connection
        passwordCleared = response.passwordCleared === true
      }
      if (saved === undefined) throw new Error(t('loadFailed'))
      props.onSaved(saved, passwordCleared)
      props.onClose()
    } catch (error) {
      notify('error', errorText(error))
      if (!markFieldError(error)) setFormError(error)
    } finally {
      setSaving(false)
    }
  }

  const passwordHint = props.mode === 'edit'
    ? (props.connection?.hasPassword === true ? t('hasPassword') : t('noPassword'))
    : undefined
  const typeOptions = props.types.length === 0
    ? [{ value: form.type, label: form.type }]
    : props.types.map(entry => ({ value: entry.key, label: entry.label }))

  return (
    <>
      <Modal
        title={props.mode === 'create' ? t('createTitle') : t('editTitle')}
        onClose={requestClose}
        closeLabel={t('close')}
        Portal={props.Portal}
        footer={(
        <>
          <Button onClick={requestClose} disabled={saving}>{t('cancel')}</Button>
          <Button
            onClick={() => { void handleTest() }}
            loading={testing}
            disabled={saving || creating}
          >{testing ? t('testing') : t('test')}</Button>
          <Button
            variant="primary"
            onClick={() => { void handleSave() }}
            loading={saving}
            disabled={testing}
          >{saving ? t('saving') : t('save')}</Button>
        </>
        )}
      >
      <div className={gridClass}>
        <Field label={t('name')} htmlFor="dbc-conn-name" required error={fieldErrors.name ?? null}>
          <Input
            id="dbc-conn-name"
            value={form.name}
            onChange={event => update({ name: event.target.value })}
          />
        </Field>
        <Field label={t('type')} htmlFor="dbc-conn-type" error={fieldErrors.type ?? null}>
          {props.mode === 'create' ? (
            <Select
              id="dbc-conn-type"
              value={form.type}
              options={typeOptions}
              onChange={event => changeType(event.target.value)}
            />
          ) : (
            <Input id="dbc-conn-type" value={props.connection?.typeLabel ?? typeInfo?.label ?? form.type} readOnly />
          )}
        </Field>

        {fields.host ? (
          fileMode ? (
            <Field
              label={t('sqlitePath')}
              htmlFor="dbc-conn-host"
              hint={t('sqlitePathHint')}
              error={fieldErrors.host ?? null}
              span={span}
            >
              <Input
                id="dbc-conn-host"
                value={form.host}
                spellCheck={false}
                placeholder="/absolute/path/database.sqlite"
                onChange={event => update({ host: event.target.value })}
              />
              <div className="dbc-form-actions">
                <Button
                  size="small"
                  loading={creating}
                  disabled={form.host.trim() === '' || saving}
                  onClick={() => { void handleCreateSqlite() }}
                >
                  <Icon name="plus" size={12} />{t('sqliteCreate')}
                </Button>
              </div>
            </Field>
          ) : (
            <Field label={t('host')} htmlFor="dbc-conn-host" error={fieldErrors.host ?? null}>
              <Input
                id="dbc-conn-host"
                value={form.host}
                spellCheck={false}
                placeholder="localhost"
                onChange={event => update({ host: event.target.value })}
              />
            </Field>
          )
        ) : null}

        {fields.port ? (
          <Field label={t('port')} htmlFor="dbc-conn-port" error={fieldErrors.port ?? null}>
            <Input
              id="dbc-conn-port"
              type="number"
              min={1}
              max={65535}
              value={form.port}
              placeholder={typeInfo?.defaultPort === undefined ? '' : String(typeInfo.defaultPort)}
              onChange={event => update({ port: event.target.value })}
            />
          </Field>
        ) : null}

        {fields.username ? (
          <Field label={t('username')} htmlFor="dbc-conn-username" error={fieldErrors.username ?? null}>
            <Input
              id="dbc-conn-username"
              value={form.username}
              autoComplete="off"
              onChange={event => update({ username: event.target.value })}
            />
          </Field>
        ) : null}

        {fields.password ? (
          <Field label={t('password')} htmlFor="dbc-conn-password" hint={passwordHint} error={fieldErrors.password ?? null}>
            <Input
              id="dbc-conn-password"
              type="password"
              value={form.password}
              autoComplete="new-password"
              placeholder={props.mode === 'edit' ? t('passwordKeep') : t('optional')}
              onChange={event => {
                setPasswordEdited(true)
                update({ password: event.target.value })
              }}
            />
          </Field>
        ) : null}

        {fields.database ? (
          <Field
            label={databaseLabel}
            htmlFor="dbc-conn-database"
            hint={databaseKind === 'index' ? '0–15' : undefined}
            error={fieldErrors.database ?? null}
          >
            <Input
              id="dbc-conn-database"
              type={databaseKind === 'index' ? 'number' : 'text'}
              min={databaseKind === 'index' ? 0 : undefined}
              max={databaseKind === 'index' ? 15 : undefined}
              value={form.database}
              onChange={event => update({ database: event.target.value })}
            />
          </Field>
        ) : null}

        {fields.schema ? (
          <Field label={t('schema')} htmlFor="dbc-conn-schema" error={fieldErrors.schema ?? null}>
            <Input
              id="dbc-conn-schema"
              value={form.schema}
              spellCheck={false}
              placeholder="public"
              onChange={event => update({ schema: event.target.value })}
            />
          </Field>
        ) : null}

        {fields.ssl ? (
          <Field
            label={t('sslMode')}
            htmlFor="dbc-conn-ssl"
            error={fieldErrors.sslMode ?? null}
            hint={form.type === 'redis' ? t('redisSslHint') : undefined}
          >
            <Select
              id="dbc-conn-ssl"
              value={form.sslMode}
              options={SSL_OPTIONS}
              onChange={event => update({ sslMode: event.target.value as SslMode })}
            />
          </Field>
        ) : null}

        <Field label={t('color')} htmlFor="dbc-conn-color" error={fieldErrors.color ?? null}>
          <Select
            id="dbc-conn-color"
            value={form.color}
            options={COLOR_OPTIONS}
            onChange={event => update({ color: event.target.value as ConnectionColor })}
          />
        </Field>

        {fields.url ? (
          <Field
            label={t('url')}
            htmlFor="dbc-conn-url"
            span={span}
            error={fieldErrors.url ?? null}
            hint={urlEditing ? t('urlHint') : t('urlMaskedHint')}
          >
            {urlEditing ? (
              <Input
                id="dbc-conn-url"
                value={form.url}
                spellCheck={false}
                className="dbc-mono"
                placeholder={typeInfo?.urlSchemes[0] ?? 'scheme://…'}
                onChange={event => update({ url: event.target.value })}
              />
            ) : (
              <div className="dbc-form-actions">
                <Input id="dbc-conn-url" value={originalUrl ?? ''} readOnly className="dbc-mono" spellCheck={false} />
                <Button
                  size="small"
                  onClick={() => {
                    setUrlEditing(true)
                    update({ url: '' })
                  }}
                >{t('resetUrl')}</Button>
              </div>
            )}
          </Field>
        ) : null}

        <Field label={t('notes')} htmlFor="dbc-conn-notes" span={span} error={fieldErrors.notes ?? null}>
          <TextArea
            id="dbc-conn-notes"
            rows={3}
            value={form.notes}
            onChange={event => update({ notes: event.target.value })}
          />
        </Field>

        <div className={span ? 'dbc-field dbc-span-2' : 'dbc-field'}>
          <label className="dbc-checkbox">
            <input
              type="checkbox"
              checked={form.allowWrites}
              onChange={event => update({ allowWrites: event.target.checked })}
            />
            {t('allowWrites')}
          </label>
          <span className="dbc-field-hint">{t('allowWritesHint')}</span>
        </div>
      </div>

      {formError === null ? null : <ErrorBanner error={formError} />}
      {testState === null ? null : (
        <div
          className={`dbc-form-test${testState.ok ? ' dbc-form-test--ok' : ' dbc-form-test--error'}`}
          role="status"
        >
          {testState.ok ? testState.text : `${t('testFailed')} · ${testState.text}`}
        </div>
      )}
      </Modal>
      {confirmClose ? (
        <ConfirmDialog
          title={t('discardFormTitle')}
          message={t('discardFormHint')}
          confirmLabel={t('discardAndContinue')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setConfirmClose(false)}
          onConfirm={() => {
            setConfirmClose(false)
            props.onClose()
          }}
        />
      ) : null}
    </>
  )
}
