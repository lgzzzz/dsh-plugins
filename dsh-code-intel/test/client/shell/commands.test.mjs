import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMenuModel, commandAvailability } from '../../../src/client/shell/commands.ts'

const CAPABILITIES = { hover: true, definition: true, references: true, documentSymbol: true }

function context(overrides = {}) {
  return {
    connected: true,
    serverState: 'ready',
    capabilities: CAPABILITIES,
    editorReady: true,
    hasCursor: true,
    hasDocument: true,
    canPreview: true,
    hasPath: true,
    ...overrides,
  }
}

test('all commands are enabled when the server is ready and the editor has a cursor', () => {
  const availability = commandAvailability(context())
  for (const [id, state] of Object.entries(availability)) {
    assert.equal(state.enabled, true, `${id} should be enabled`)
    assert.equal(state.reason, undefined)
  }
  const menu = buildMenuModel(context())
  assert.deepEqual(menu.map(entry => entry.id), ['outline', 'problems', 'reload', 'restart', 'copyPath', 'preview'])
  assert.ok(menu.every(entry => entry.enabled))
  assert.equal(menu[0].labelKey, 'action.showOutline')
  assert.equal(menu[5].labelKey, 'action.openPreview')
})

test('disconnected state disables server and connection-backed commands with reasons', () => {
  const availability = commandAvailability(context({ connected: false }))
  assert.equal(availability.gotoDefinition.enabled, false)
  assert.equal(availability.gotoDefinition.reason, 'reason.disconnected')
  assert.equal(availability.references.reason, 'reason.disconnected')
  assert.equal(availability.outline.reason, 'reason.disconnected')
  assert.equal(availability.reload.reason, 'reason.disconnected')
  assert.equal(availability.restart.reason, 'reason.disconnected')
  // Problems, copy path, and the standard-preview switch do not need the language server.
  assert.equal(availability.problems.enabled, true)
  assert.equal(availability.copyPath.enabled, true)
  assert.equal(availability.preview.enabled, true)
})

test('not ready and unsupported capabilities disable only the affected commands', () => {
  const starting = commandAvailability(context({ serverState: 'starting' }))
  for (const id of ['gotoDefinition', 'references', 'outline']) {
    assert.equal(starting[id].enabled, false)
    assert.equal(starting[id].reason, 'reason.notReady')
  }
  assert.equal(starting.reload.enabled, true)
  assert.equal(starting.restart.enabled, true)
  assert.equal(starting.problems.enabled, true)

  const unsupported = commandAvailability(context({
    capabilities: { ...CAPABILITIES, references: false, documentSymbol: false },
  }))
  assert.equal(unsupported.references.reason, 'reason.unsupported')
  assert.equal(unsupported.outline.reason, 'reason.unsupported')
  assert.equal(unsupported.gotoDefinition.enabled, true)
  // A failed/crashed server can still be restarted if the document is readable.
  const failed = commandAvailability(context({ serverState: 'failed' }))
  assert.equal(failed.gotoDefinition.reason, 'reason.notReady')
  assert.equal(failed.restart.enabled, true)
})

test('editor readiness, cursor, document and preview gating', () => {
  const editorPending = commandAvailability(context({ editorReady: false }))
  assert.equal(editorPending.gotoDefinition.reason, 'reason.editorNotReady')
  assert.equal(editorPending.references.reason, 'reason.editorNotReady')
  assert.equal(editorPending.outline.enabled, true, 'outline does not need an editor handle')

  const noCursor = commandAvailability(context({ hasCursor: false }))
  assert.equal(noCursor.gotoDefinition.enabled, true)
  assert.equal(noCursor.references.reason, 'reason.noCursor')

  const noDocument = commandAvailability(context({ hasDocument: false }))
  for (const id of ['gotoDefinition', 'references', 'outline', 'problems', 'restart']) {
    assert.equal(noDocument[id].reason, 'reason.noDocument', `${id} should require a document`)
  }
  assert.equal(noDocument.reload.enabled, true)
  assert.equal(noDocument.copyPath.enabled, true)
})

test('preview action is omitted from the menu when no standard preview type exists', () => {
  const flags = context({ canPreview: false })
  const availability = commandAvailability(flags)
  assert.equal(availability.preview.enabled, false)
  assert.equal(availability.preview.reason, 'reason.unavailable')
  const menu = buildMenuModel(flags)
  assert.deepEqual(menu.map(entry => entry.id), ['outline', 'problems', 'reload', 'restart', 'copyPath'])
  assert.ok(!menu.some(entry => entry.id === 'preview'))
})

test('menu model carries disabled reasons for unsupported capabilities', () => {
  const menu = buildMenuModel(context({
    serverState: 'initializing',
    capabilities: { ...CAPABILITIES, documentSymbol: false },
    hasPath: false,
  }))
  const byId = Object.fromEntries(menu.map(entry => [entry.id, entry]))
  assert.equal(byId.outline.enabled, false)
  assert.equal(byId.outline.reason, 'reason.notReady')
  assert.equal(byId.problems.enabled, true)
  assert.equal(byId.copyPath.enabled, false)
  assert.equal(byId.copyPath.reason, 'reason.unavailable')
  assert.equal(byId.reload.enabled, true)
})
