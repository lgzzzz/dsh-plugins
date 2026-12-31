/**
 * 「节点」页签：导入订阅、列出节点库存、进入即自动测一轮可用性与延迟；有结果时按延迟升序展示。
 *
 * 节点地址与端口照原样显示；凭据（UUID / 密码）不在界面出现 —— 后端也不会送过来。
 * 默认出口与每条规则走哪个节点都在「规则」页签里选，这里只报告库存。
 */

import { useEffect, useState } from 'react'
import type { LatencyResult, NodeSummary, SubscriptionSummary } from './api.ts'
import { Actions, Button, Empty, Field, Form, Hint, TextInput } from './Controls.tsx'
import { sortNodesByLatency } from './latency-order.ts'
import { nodeLabelOf } from './labels.ts'
import { fill } from './locale.ts'
import { useTranslate } from './locale-context.tsx'
import css from './Panel.module.css'

/** {@link NodesTab} 的入参。 */
export interface NodesTabProps {
  /** 当前库存里的节点。 */
  nodes: readonly NodeSummary[]
  /** 已导入的订阅来源。 */
  subscriptions: readonly SubscriptionSummary[]
  /** 是否有写操作在途。 */
  busy: boolean
  /** 是否正在测节点可用性与延迟。 */
  latencyTesting: boolean
  /** 最近一轮逐节点测速结果。 */
  latencyResults: readonly LatencyResult[]
  /** 最近一轮测速的测试网址。 */
  latencyUrl: string
  /** 后端对最近一轮测速的说明。 */
  latencyMessage: string
  /** 导入一条订阅；已有订阅时后端会替换当前订阅及其全部节点。 */
  onImport: (url: string, name: string) => void
  /** 对全部节点测一轮可用性与延迟。 */
  onLatency: () => void
}

/**
 * 渲染节点页签。
 * @param props - 节点库存、订阅与动作回调。
 * @returns 页签内容。
 */
export function NodesTab(props: NodesTabProps) {
  const t = useTranslate()
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const subscription = props.subscriptions[0]
  // 轮询会每 2 秒换一份 state 对象；按节点 id 集合做签名，节点没变就不重复触发测速。
  const nodeSignature = props.nodes.map((node) => node.id).sort().join('\n')
  const { onLatency } = props

  // 进入页签（NodesTab 只在 tab === 'nodes' 时挂载）及节点集合变化（如导入替换订阅）时自动测一轮。
  useEffect(() => {
    if (nodeSignature === '') return
    onLatency()
  }, [nodeSignature, onLatency])

  // 只认当前库存里的节点结果：导入替换订阅后旧节点结果不参与统计、排序与展示。
  const nodeIds = new Set(props.nodes.map((node) => node.id))
  const currentResults = props.latencyResults.filter((result) => nodeIds.has(result.nodeId))
  const resultsById = new Map(currentResults.map((result) => [result.nodeId, result]))
  const okCount = currentResults.filter((result) => result.ok).length
  const orderedNodes = sortNodesByLatency(props.nodes, currentResults)
  const summaryParts: string[] = []
  if (props.latencyTesting) {
    if (currentResults.length > 0) {
      summaryParts.push(fill(t('nodes.latencyRetesting'), {
        ok: String(okCount),
        total: String(currentResults.length),
      }))
      if (props.latencyUrl !== '') {
        summaryParts.push(fill(t('nodes.latencyUrl'), { url: props.latencyUrl }))
      }
    } else {
      summaryParts.push(t('nodes.latencyTestingAll'))
    }
  } else if (currentResults.length > 0) {
    summaryParts.push(fill(t('nodes.latencySummary'), {
      ok: String(okCount),
      total: String(currentResults.length),
    }))
    if (props.latencyUrl !== '') {
      summaryParts.push(fill(t('nodes.latencyUrl'), { url: props.latencyUrl }))
    }
  } else if (props.latencyMessage !== '') {
    summaryParts.push(props.latencyMessage)
  }
  const summary = summaryParts.join(' · ')

  return (
    <div>
      {subscription === undefined ? null : (
        <div className={css['replaceNotice']} role="note">
          {t('nodes.replaceNotice')}
        </div>
      )}
      <Form>
        <Actions place="lead">
          <Button
            variant="primary"
            disabled={props.busy || url.trim() === ''}
            onClick={() => {
              props.onImport(url.trim(), name.trim())
              setUrl('')
            }}
          >
            {subscription === undefined ? t('nodes.import') : t('nodes.importReplace')}
          </Button>
          <Button
            disabled={props.busy || props.latencyTesting || props.nodes.length === 0}
            onClick={props.onLatency}
          >
            {props.latencyTesting ? t('nodes.latencyTesting') : t('nodes.latency')}
          </Button>
        </Actions>
        <Field label={t('nodes.url')} span="wide">
          <TextInput
            value={url}
            placeholder="https://example.com/sub?token=…"
            onChange={(event) => { setUrl(event.target.value) }}
          />
        </Field>
        <Field label={t('nodes.name')}>
          <TextInput
            value={name}
            onChange={(event) => { setName(event.target.value) }}
          />
        </Field>
      </Form>

      {props.nodes.length === 0 || summary === '' ? null : (
        <div
          className={css['latencySummary']}
          role="status"
          title={props.latencyMessage === '' ? undefined : props.latencyMessage}
        >
          {summary}
        </div>
      )}
      {props.nodes.length === 0 ? <Empty>{t('nodes.empty')}</Empty> : null}
      {orderedNodes.map((node) => {
        const result = resultsById.get(node.id)
        let statusText = ''
        let statusState: 'testing' | 'ok' | 'fail' | undefined
        if (result !== undefined) {
          if (result.ok) {
            statusState = 'ok'
            statusText = result.ms === undefined
              ? t('nodes.latencyAvailable')
              : fill(t('nodes.latencyOk'), { ms: String(result.ms) })
          } else {
            statusState = 'fail'
            const reason = result.error === undefined || result.error === ''
              ? t('nodes.latencyErrorFallback')
              : result.error
            statusText = fill(t('nodes.latencyFail'), { error: reason })
          }
        } else if (props.latencyTesting) {
          statusState = 'testing'
          statusText = t('nodes.latencyTesting')
        }
        return (
          <div key={node.id} className={css['row']}>
            <span className={css['ruleMain']}>
              <span className={css['ruleName']}>{nodeLabelOf(node)}</span>
              <span className={css['ruleMatch']}>
                {node.protocol} · {node.server}:{node.port}
              </span>
            </span>
            {statusText === '' ? null : (
              <span
                className={css['nodeStatus']}
                data-state={statusState}
                title={statusText}
              >
                {statusText}
              </span>
            )}
          </div>
        )
      })}

      {subscription === undefined ? null : (
        <Hint space="spaced">
          {t('nodes.subscriptions')}：
          {fill(t('nodes.subscriptionSummary'), {
            name: subscription.name,
            count: String(subscription.nodeCount),
          })}
        </Hint>
      )}
    </div>
  )
}
