/**
 * M7 L-301/L-309 replay acceptance: idempotent replay of terminal request records and
 * persisted handoff tombstones on a locked instance or a read-only (stale)
 * room. Pending replays and same-key-different-body conflicts must still go
 * through the write gate / validation, and replays must not write to disk.
 *
 * Run: node scripts/l301-replay-acceptance.mjs
 */
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore } from '../lib/store.js'
import { HubError, ErrorCodes } from '../lib/errors.js'

let passed = 0, failed = 0
const failures = []
function check(name, cond, info) {
  if (cond) { passed += 1; return true }
  failed += 1; failures.push({ name, info })
  console.log(`FAIL ${name}${info !== undefined ? ` :: ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`)
  return false
}

function makeLogger() {
  const logs = []
  const log = { info: m => logs.push(['info', m]), warn: m => logs.push(['warn', m]), error: m => logs.push(['error', m]) }
  return { logs, log }
}

function makeServices(wsPath) {
  return {
    __hubDefinitions: {
      snapshot: async () => ({
        raw: [{
          id: 'dsh-implementer', type: 'dsh', displayName: '实现工程师', role: '实现工程师',
          persona: 'p', models: [], supportedTiers: ['follow', 'ask', 'full'], defaultTier: 'follow',
          dsh: { agentPreset: 'agent-hub-member' },
        }],
        integrity: { status: 'ok', paused: false },
      }),
    },
    workspaceRegistry: {
      get: id => id === 'ws1' ? { id: 'ws1', title: 'WS', path: wsPath } : undefined,
      get archivedSessionIds() { return [] },
    },
    agentPresets: { list: async () => [{ id: 'standard', name: 'Standard' }], defaultId: 'standard' },
    sessionController: { list: async () => ({ items: [] }), create: async () => ({ sessionId: 's' }), resolveAgent: async () => null },
    sessionQuery: { readTitleSnapshots: async ids => ids.map(id => ({ sessionId: id, status: 'fulfilled', value: {} })) },
  }
}

async function openStore({ dataDir, wsPath }) {
  const { log } = makeLogger()
  const services = makeServices(wsPath)
  const store = new HubStore({ config: { dataDir, handoffMaxBytes: 8192 }, getService: name => services[name], logger: log })
  await store.init()
  return store
}

async function dirDigest(dir) {
  const entries = []
  async function walk(path, rel) {
    const items = await readdir(path, { withFileTypes: true })
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of items) {
      const full = join(path, entry.name)
      const r = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(full, r)
      else if (entry.isFile()) entries.push(`${r}:${createHash('sha256').update(await readFile(full)).digest('hex')}`)
    }
  }
  await walk(dir, '')
  return entries.join('\n')
}

function handoffRecord(roomId, requestId, index, overrides = {}) {
  const target = { mode: 'existing', sessionId: 'sess-1' }
  const createdRequest = { title: 'T', body: `B${index}`, target, acknowledgedAgentPreset: 'standard' }
  return {
    id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    roomId, requestId, title: 'T', body: `B${index}`, target,
    acknowledgedAgentPreset: 'standard', createdRequest,
    status: 'injected', createdAt: new Date(1000 + index).toISOString(), targetSessionId: 'sess-1',
    ...overrides,
  }
}

function handoffFields(requestId, body) {
  return {
    requestId, title: 'T', body,
    target: { mode: 'existing', sessionId: 'sess-1' },
    acknowledgedAgentPreset: 'standard',
  }
}

async function expectError(promise) {
  try {
    return await promise
  } catch (error) {
    return error
  }
}

const dataDir = await mkdtemp(join(tmpdir(), 'agent-hub-m7-l301-data-'))
const wsPath = await mkdtemp(join(tmpdir(), 'agent-hub-m7-l301-ws-'))
const missingMemberId = '00000000-0000-4000-8000-000000000001'
const termRemoveId = 'm7-term-remove-1'
const termFields = handoffFields('m7-handoff-500', 'B500')
const tombFields = handoffFields('m7-handoff-000', 'B0')

try {
  // ---------- Setup on a normal writer instance ----------
  let storeA = await openStore({ dataDir, wsPath })
  const { room } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301' })
  const { room: room2 } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 pending' })
  const roomId = room.id
  const room2Id = room2.id

  // L-301 createRoom/addMember terminal-record and tombstone fixtures.
  const createReq = { workspaceId: 'ws1', title: 'M7 L301 created', requestId: 'm7-create-alive' }
  const { room: room3 } = await storeA.createRoom(createReq)
  const room3Id = room3.id
  const addReq = { definitionId: 'dsh-implementer', name: 'm7 member' }
  const { member: member3 } = await storeA.addMember(room3Id, addReq, { requestId: 'm7-add-alive' })
  check('setup createRoom/addMember with requestId', !!room3?.id && !!member3?.id, { roomId: room3?.id, memberId: member3?.id })
  const { room: room4 } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 tomb', requestId: 'm7-create-tomb' })
  await storeA.deleteRoom(room4.id)
  check('setup createRoom tombstone via deleteRoom', true)
  // L-333: legacy createRoom canonicals recorded before acpFull existed still replay.
  const legacyState = storeA.requireState(room3Id)
  delete legacyState.room.createdRequest.settings.riskConfirmations.acpFull
  await storeA.commitRoom(legacyState, legacyState.room)
  const legacyAlive = await storeA.createRoom(createReq)
  check('L-333 legacy createdRequest without acpFull replays', legacyAlive?.replayed === true && legacyAlive?.room?.id === room3Id, legacyAlive?.room?.id)
  const tombKey = 'room:m7-create-tomb'
  const tombEntry = storeA.createdRequests.get(tombKey)
  if (tombEntry?.canonical?.settings?.riskConfirmations) {
    delete tombEntry.canonical.settings.riskConfirmations.acpFull
    await storeA.persistCreatedRequests()
  }
  const legacyTomb = await expectError(storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 tomb', requestId: 'm7-create-tomb' }))
  check('L-333 legacy tombstone canonical without acpFull replays 410 STALE', legacyTomb instanceof HubError && legacyTomb.code === ErrorCodes.STALE && legacyTomb.status === 410, legacyTomb && { code: legacyTomb.code, status: legacyTomb.status })
  const { member: memberTomb } = await storeA.addMember(roomId, { definitionId: 'dsh-implementer', name: 'm7 tomb member' }, { requestId: 'm7-add-tomb' })
  await storeA.removeMember(roomId, memberTomb.id, { requestId: 'm7-remove-tomb' })
  check('setup addMember tombstone via removeMember', true)

  // Terminal requestLog record via removeMember (missing member -> {removed, already, replayed?}).
  const first = await storeA.removeMember(roomId, missingMemberId, { requestId: termRemoveId })
  check('setup terminal removeMember record', first?.removed === true && first?.already === true && first?.replayed === undefined, first)

  // Six-write-route terminal records (L-309): disconnect, postMessage, postTurns,
  // confirmRisk, decideApproval and beginHandoff.
  const discRes = await storeA.disconnectMember(room3Id, member3.id, { requestId: 'm7-disconnect-1' })
  check('setup disconnectMember record', !!discRes?.member?.id, discRes?.member?.id)
  const { room: msgRoom } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 msg' })
  const { member: msgMember } = await storeA.addMember(msgRoom.id, addReq)
  const msgRes = await storeA.postMessage(msgRoom.id, { text: 'm7 replay message', mentions: [], requestId: 'm7-msg-1' })
  check('setup postMessage record', !!msgRes?.message?.id && !!msgRes?.turn?.id, { msg: msgRes?.message?.id, turn: msgRes?.turn?.id })
  const { room: turnRoom } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 turns' })
  const { member: turnMember } = await storeA.addMember(turnRoom.id, addReq)
  const turnRes = await storeA.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'run once', requestId: 'm7-turn-1',
  })
  check('setup postTurns record', !!turnRes?.turn?.id && !!turnRes?.message?.id, turnRes?.turn?.id)
  const riskRes = await storeA.confirmRisk(room3Id, { kind: 'parallel' }, { requestId: 'm7-risk-1' })
  check('setup confirmRisk record', riskRes?.riskConfirmations?.parallel === true, riskRes?.riskConfirmations)
  const approvalId = '33333333-3333-4333-8333-000000000001'
  await storeA.writeApprovals(storeA.requireState(room3Id), [{
    id: approvalId, roomId: room3Id, memberId: member3.id, source: 'dsh', toolName: 'bash', title: 'decision',
    options: [{ label: 'Allow once', kind: 'allow-once', id: 'opt-allow-once' }, { label: 'Reject', kind: 'reject', id: 'opt-reject' }],
    status: 'allowed', createdAt: new Date(6000).toISOString(), decidedAt: new Date(7000).toISOString(),
    decidedBy: 'user', decision: 'allow-once', decisionRequestId: 'm7-approval-1', decidedOptionId: 'opt-allow-once',
  }])
  check('setup decideApproval terminal record', true)
  // Minimal (huge-body) handoff tombstone for L-322: replay must carry minimal:true.
  const hugeBody = 'X'.repeat(70000)
  const { room: minRoom } = await storeA.createRoom({ workspaceId: 'ws1', title: 'M7 L301 minimal tombstone' })
  const minItems = [handoffRecord(minRoom.id, 'm7-handoff-000', 0, {
    body: hugeBody,
    createdRequest: { title: 'T', body: hugeBody, target: { mode: 'existing', sessionId: 'sess-1' }, acknowledgedAgentPreset: 'standard' },
  })]
  for (let i = 1; i <= 500; i += 1) minItems.push(handoffRecord(minRoom.id, `m7-handoff-${String(i).padStart(3, '0')}`, i))
  const stateMin = storeA.requireState(minRoom.id)
  await storeA.commitHandoffs(stateMin, minItems)
  check('setup minimal tombstone for huge handoff', stateMin.room.handoffTombstones?.['m7-handoff-000']?.minimal === true)

  // 501 injected handoffs: oldest (m7-handoff-000) trimmed into a persisted tombstone.
  const items = []
  for (let i = 0; i < 501; i += 1) items.push(handoffRecord(roomId, `m7-handoff-${String(i).padStart(3, '0')}`, i))
  const stateA = storeA.requireState(roomId)
  await storeA.commitHandoffs(stateA, items)
  const tombstones = stateA.room.handoffTombstones
  check('setup tombstone for trimmed handoff', !!tombstones?.['m7-handoff-000'], Object.keys(tombstones ?? {}).slice(0, 3))
  check('setup terminal handoff kept', stateA.handoffs.some(h => h.requestId === 'm7-handoff-500' && h.status === 'injected'))
  check('setup handoffs capped to limit', stateA.handoffs.length === 500, stateA.handoffs.length)

  await storeA.close()

  // ---------- Locked instance (second store on the same dataDir) ----------
  const storeLock = await openStore({ dataDir, wsPath })
  check('lock holder is writable', storeLock.locked === false, { locked: storeLock.locked })
  const storeB = await openStore({ dataDir, wsPath })
  check('second instance is locked', storeB.locked === true, { locked: storeB.locked })

  // A pending handoff in the locked instance's memory (loaded pending records are
  // normalized to terminal on restart, so inject a fresh pending one for the gate check).
  const lockedPending = handoffFields('m7-pending-locked', 'BP')
  storeB.requireState(room2Id).handoffs.push({
    id: '22222222-2222-4222-8222-000000000001', roomId: room2Id, title: 'T', body: 'BP',
    target: { mode: 'existing', sessionId: 'sess-1' }, acknowledgedAgentPreset: 'standard',
    status: 'pending', createdAt: new Date(5000).toISOString(), requestId: 'm7-pending-locked',
  })

  const beforeLocked = await dirDigest(dataDir)

  const rTerm = await storeB.removeMember(roomId, missingMemberId, { requestId: termRemoveId })
  check('locked replay terminal removeMember returns 200 result', rTerm?.replayed === true && rTerm?.removed === true && rTerm?.already === true, rTerm)

  const hTerm = await storeB.preflightHandoff(roomId, termFields)
  check('locked replay terminal handoff returns 200 result', hTerm?.replayed === true && hTerm?.handoff?.id === '11111111-1111-4111-8111-000000000500' && hTerm?.handoff?.body === 'B500', hTerm)

  const hTomb = await storeB.preflightHandoff(roomId, tombFields)
  check('locked replay handoff tombstone returns 200 result', hTomb?.replayed === true && hTomb?.handoff?.id === '11111111-1111-4111-8111-000000000000' && hTomb?.handoff?.body === 'B0', hTomb)

  const hTermConflict = await expectError(storeB.preflightHandoff(roomId, { ...termFields, body: 'DIFFERENT' }))
  check('locked terminal handoff same key different body 409', hTermConflict instanceof HubError && hTermConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && hTermConflict.status === 409, hTermConflict && { code: hTermConflict.code, status: hTermConflict.status })

  const hTombConflict = await expectError(storeB.preflightHandoff(roomId, { ...tombFields, body: 'DIFFERENT' }))
  check('locked tombstone same key different body 409', hTombConflict instanceof HubError && hTombConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && hTombConflict.status === 409, hTombConflict && { code: hTombConflict.code, status: hTombConflict.status })

  const hPending = await expectError(storeB.preflightHandoff(room2Id, lockedPending))
  check('locked pending handoff still blocked by write gate (409 LOCKED)', hPending instanceof HubError && hPending.code === ErrorCodes.LOCKED && hPending.status === 409, hPending && { code: hPending.code, status: hPending.status })

  const wNew = await expectError(storeB.removeMember(room2Id, missingMemberId, { requestId: 'm7-new-write-locked' }))
  check('locked new write still blocked by write gate (409 LOCKED)', wNew instanceof HubError && wNew.code === ErrorCodes.LOCKED && wNew.status === 409, wNew && { code: wNew.code, status: wNew.status })

  const hNew = await expectError(storeB.preflightHandoff(room2Id, handoffFields('m7-new-handoff-locked', 'BN')))
  check('locked new handoff still blocked by write gate (409 LOCKED)', hNew instanceof HubError && hNew.code === ErrorCodes.LOCKED && hNew.status === 409, hNew && { code: hNew.code, status: hNew.status })

  const cExisting = await storeB.createRoom(createReq)
  check('locked replay createRoom existing returns 200 result', cExisting?.replayed === true && cExisting?.room?.id === room3Id, cExisting?.room?.id)
  const cExistingConflict = await expectError(storeB.createRoom({ ...createReq, title: 'DIFFERENT' }))
  check('locked createRoom existing same key different body 409', cExistingConflict instanceof HubError && cExistingConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && cExistingConflict.status === 409, cExistingConflict && { code: cExistingConflict.code, status: cExistingConflict.status })
  const cTomb = await expectError(storeB.createRoom({ workspaceId: 'ws1', title: 'M7 L301 tomb', requestId: 'm7-create-tomb' }))
  check('locked createRoom tombstone returns 410 STALE', cTomb instanceof HubError && cTomb.code === ErrorCodes.STALE && cTomb.status === 410, cTomb && { code: cTomb.code, status: cTomb.status })
  const cTombConflict = await expectError(storeB.createRoom({ workspaceId: 'ws1', title: 'DIFFERENT', requestId: 'm7-create-tomb' }))
  check('locked createRoom tombstone same key different body 409', cTombConflict instanceof HubError && cTombConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && cTombConflict.status === 409, cTombConflict && { code: cTombConflict.code, status: cTombConflict.status })
  const cNew = await expectError(storeB.createRoom({ workspaceId: 'ws1', title: 'M7 L301 new', requestId: 'm7-create-new-locked' }))
  check('locked new createRoom still blocked by write gate (409 LOCKED)', cNew instanceof HubError && cNew.code === ErrorCodes.LOCKED && cNew.status === 409, cNew && { code: cNew.code, status: cNew.status })
  const mExisting = await storeB.addMember(room3Id, addReq, { requestId: 'm7-add-alive' })
  check('locked replay addMember existing returns 200 result', mExisting?.replayed === true && mExisting?.member?.id === member3.id, mExisting?.member?.id)
  const mExistingConflict = await expectError(storeB.addMember(room3Id, { ...addReq, name: 'DIFFERENT' }, { requestId: 'm7-add-alive' }))
  check('locked addMember existing same key different body 409', mExistingConflict instanceof HubError && mExistingConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && mExistingConflict.status === 409, mExistingConflict && { code: mExistingConflict.code, status: mExistingConflict.status })
  const mTomb = await expectError(storeB.addMember(roomId, { definitionId: 'dsh-implementer', name: 'm7 tomb member' }, { requestId: 'm7-add-tomb' }))
  check('locked addMember tombstone returns 410 STALE', mTomb instanceof HubError && mTomb.code === ErrorCodes.STALE && mTomb.status === 410, mTomb && { code: mTomb.code, status: mTomb.status })
  const mTombConflict = await expectError(storeB.addMember(roomId, { definitionId: 'dsh-implementer', name: 'DIFFERENT' }, { requestId: 'm7-add-tomb' }))
  check('locked addMember tombstone same key different body 409', mTombConflict instanceof HubError && mTombConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && mTombConflict.status === 409, mTombConflict && { code: mTombConflict.code, status: mTombConflict.status })
  const mNew = await expectError(storeB.addMember(room3Id, addReq, { requestId: 'm7-add-new-locked' }))
  check('locked new addMember still blocked by write gate (409 LOCKED)', mNew instanceof HubError && mNew.code === ErrorCodes.LOCKED && mNew.status === 409, mNew && { code: mNew.code, status: mNew.status })

  // Six-write-route terminal replays and write-gate checks (L-309).
  const dTerm = await storeB.disconnectMember(room3Id, member3.id, { requestId: 'm7-disconnect-1' })
  check('locked replay disconnectMember returns 200 result', dTerm?.replayed === true && dTerm?.member?.id === member3.id, dTerm?.replayed)
  const dNewLocked = await expectError(storeB.disconnectMember(room3Id, member3.id, { requestId: 'm7-new-disconnect-locked' }))
  check('locked new disconnectMember still blocked by write gate (409 LOCKED)', dNewLocked instanceof HubError && dNewLocked.code === ErrorCodes.LOCKED && dNewLocked.status === 409, dNewLocked && { code: dNewLocked.code, status: dNewLocked.status })
  const pMsg = await storeB.postMessage(msgRoom.id, { text: 'm7 replay message', mentions: [], requestId: 'm7-msg-1' })
  check('locked replay postMessage returns 200 result', pMsg?.replayed === true && !!pMsg?.message?.id && !!pMsg?.turn?.id, pMsg?.replayed)
  const pMsgConflict = await expectError(storeB.postMessage(msgRoom.id, { text: 'DIFFERENT', mentions: [], requestId: 'm7-msg-1' }))
  check('locked postMessage same key different body 409', pMsgConflict instanceof HubError && pMsgConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && pMsgConflict.status === 409, pMsgConflict && { code: pMsgConflict.code, status: pMsgConflict.status })
  const pMsgNew = await expectError(storeB.postMessage(msgRoom.id, { text: 'new', mentions: [], requestId: 'm7-new-msg-locked' }))
  check('locked new postMessage still blocked by write gate (409 LOCKED)', pMsgNew instanceof HubError && pMsgNew.code === ErrorCodes.LOCKED && pMsgNew.status === 409, pMsgNew && { code: pMsgNew.code, status: pMsgNew.status })
  const pTurns = await storeB.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'run once', requestId: 'm7-turn-1',
  })
  check('locked replay postTurns returns 200 result', pTurns?.replayed === true && !!pTurns?.turn?.id, pTurns?.replayed)
  const pTurnsConflict = await expectError(storeB.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'DIFFERENT', requestId: 'm7-turn-1',
  }))
  check('locked postTurns same key different body 409', pTurnsConflict instanceof HubError && pTurnsConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && pTurnsConflict.status === 409, pTurnsConflict && { code: pTurnsConflict.code, status: pTurnsConflict.status })
  const pTurnsNew = await expectError(storeB.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'new', requestId: 'm7-new-turn-locked',
  }))
  check('locked new postTurns still blocked by write gate (409 LOCKED)', pTurnsNew instanceof HubError && pTurnsNew.code === ErrorCodes.LOCKED && pTurnsNew.status === 409, pTurnsNew && { code: pTurnsNew.code, status: pTurnsNew.status })
  const rRisk = await storeB.confirmRisk(room3Id, { kind: 'parallel' }, { requestId: 'm7-risk-1' })
  check('locked replay confirmRisk returns 200 result', rRisk?.replayed === true && rRisk?.riskConfirmations?.parallel === true, rRisk?.replayed)
  const rRiskConflict = await expectError(storeB.confirmRisk(room3Id, { kind: 'acp', definitionId: 'other' }, { requestId: 'm7-risk-1' }))
  check('locked confirmRisk same key different body 409', rRiskConflict instanceof HubError && rRiskConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && rRiskConflict.status === 409, rRiskConflict && { code: rRiskConflict.code, status: rRiskConflict.status })
  const rRiskNew = await expectError(storeB.confirmRisk(room3Id, { kind: 'parallel' }, { requestId: 'm7-new-risk-locked' }))
  check('locked new confirmRisk still blocked by write gate (409 LOCKED)', rRiskNew instanceof HubError && rRiskNew.code === ErrorCodes.LOCKED && rRiskNew.status === 409, rRiskNew && { code: rRiskNew.code, status: rRiskNew.status })
  const pApproval = await storeB.decideApproval(room3Id, approvalId, { decision: 'allow-once', requestId: 'm7-approval-1' })
  check('locked replay decideApproval returns 200 result', pApproval?.approval?.id === approvalId && pApproval?.approval?.status === 'allowed', pApproval?.approval?.status)
  const pApprovalConflict = await expectError(storeB.decideApproval(room3Id, approvalId, { decision: 'reject', requestId: 'm7-approval-1' }))
  check('locked decideApproval same key different decision 409', pApprovalConflict instanceof HubError && pApprovalConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && pApprovalConflict.status === 409, pApprovalConflict && { code: pApprovalConflict.code, status: pApprovalConflict.status })
  const pApprovalNew = await expectError(storeB.decideApproval(room3Id, approvalId, { decision: 'allow-once', requestId: 'm7-new-approval-locked' }))
  check('locked new decideApproval still blocked by write gate (409 LOCKED)', pApprovalNew instanceof HubError && pApprovalNew.code === ErrorCodes.LOCKED && pApprovalNew.status === 409, pApprovalNew && { code: pApprovalNew.code, status: pApprovalNew.status })
  const hbTerm = await storeB.beginHandoff(roomId, handoffFields('m7-handoff-500', 'B500'))
  check('locked replay beginHandoff terminal returns 200 result', hbTerm?.replayed === true && hbTerm?.handoff?.id === '11111111-1111-4111-8111-000000000500', hbTerm?.replayed)
  const hbTomb = await storeB.beginHandoff(roomId, tombFields)
  check('locked replay beginHandoff tombstone returns 200 result', hbTomb?.replayed === true && hbTomb?.handoff?.id === '11111111-1111-4111-8111-000000000000', hbTomb?.replayed)
  const hbMin = await storeB.beginHandoff(minRoom.id, handoffFields('m7-handoff-000', hugeBody))
  check('locked replay beginHandoff minimal tombstone marks minimal', hbMin?.replayed === true && hbMin?.minimal === true && hbMin?.handoff?.body === '', hbMin && { replayed: hbMin.replayed, minimal: hbMin.minimal })
  const hbPending = await expectError(storeB.beginHandoff(room2Id, lockedPending))
  check('locked pending beginHandoff still blocked by write gate (409 LOCKED)', hbPending instanceof HubError && hbPending.code === ErrorCodes.LOCKED && hbPending.status === 409, hbPending && { code: hbPending.code, status: hbPending.status })
  const hbNewLocked = await expectError(storeB.beginHandoff(room2Id, handoffFields('m7-new-handoff-begin-locked', 'BN')))
  check('locked new beginHandoff still blocked by write gate (409 LOCKED)', hbNewLocked instanceof HubError && hbNewLocked.code === ErrorCodes.LOCKED && hbNewLocked.status === 409, hbNewLocked && { code: hbNewLocked.code, status: hbNewLocked.status })
  const hMinPreflight = await storeB.preflightHandoff(minRoom.id, handoffFields('m7-handoff-000', hugeBody))
  check('locked preflight minimal tombstone marks minimal', hMinPreflight?.replayed === true && hMinPreflight?.minimal === true && hMinPreflight?.handoff?.body === '', hMinPreflight && { replayed: hMinPreflight.replayed, minimal: hMinPreflight.minimal })

  const afterLocked = await dirDigest(dataDir)
  check('locked replays do not write to dataDir', beforeLocked === afterLocked)

  // ---------- Read-only (stale) room on the lock-holding instance ----------
  const pendingRo = handoffFields('m7-pending-ro', 'BRO')
  const begun = await storeLock.beginHandoff(room2Id, pendingRo)
  check('setup real pending handoff on lock holder', begun?.replayed === false && begun?.handoff?.status === 'pending', begun)
  const stateLock2 = storeLock.requireState(room2Id)
  check('setup pending record resident in memory', stateLock2.handoffs.some(h => h.requestId === 'm7-pending-ro' && h.status === 'pending'))

  // Remove the workspace directory: both rooms become stale (missing-dir).
  await rm(wsPath, { recursive: true, force: true })
  check('setup workspace dir removed', true)
  const beforeStale = await dirDigest(dataDir)

  const rTermRo = await storeLock.removeMember(roomId, missingMemberId, { requestId: termRemoveId })
  check('stale-room replay terminal removeMember returns 200 result', rTermRo?.replayed === true && rTermRo?.removed === true, rTermRo)

  const hTermRo = await storeLock.preflightHandoff(roomId, termFields)
  check('stale-room replay terminal handoff returns 200 result', hTermRo?.replayed === true && hTermRo?.handoff?.id === '11111111-1111-4111-8111-000000000500' && hTermRo?.handoff?.body === 'B500', hTermRo)

  const hTombRo = await storeLock.preflightHandoff(roomId, tombFields)
  check('stale-room replay handoff tombstone returns 200 result', hTombRo?.replayed === true && hTombRo?.handoff?.id === '11111111-1111-4111-8111-000000000000' && hTombRo?.handoff?.body === 'B0', hTombRo)

  const hTermConflictRo = await expectError(storeLock.preflightHandoff(roomId, { ...termFields, body: 'DIFFERENT' }))
  check('stale-room terminal handoff same key different body 409', hTermConflictRo instanceof HubError && hTermConflictRo.code === ErrorCodes.IDEMPOTENCY_CONFLICT && hTermConflictRo.status === 409, hTermConflictRo && { code: hTermConflictRo.code, status: hTermConflictRo.status })

  const hPendingRo = await expectError(storeLock.preflightHandoff(room2Id, pendingRo))
  check('stale-room pending handoff still blocked by write gate (410 STALE)', hPendingRo instanceof HubError && hPendingRo.code === ErrorCodes.STALE && hPendingRo.status === 410, hPendingRo && { code: hPendingRo.code, status: hPendingRo.status })

  const wNewRo = await expectError(storeLock.removeMember(room2Id, missingMemberId, { requestId: 'm7-new-write-ro' }))
  check('stale-room new write still blocked by write gate (410 STALE)', wNewRo instanceof HubError && wNewRo.code === ErrorCodes.STALE && wNewRo.status === 410, wNewRo && { code: wNewRo.code, status: wNewRo.status })

  const hNewRo = await expectError(storeLock.preflightHandoff(room2Id, handoffFields('m7-new-handoff-ro', 'BN')))
  check('stale-room new handoff still blocked by write gate (410 STALE)', hNewRo instanceof HubError && hNewRo.code === ErrorCodes.STALE && hNewRo.status === 410, hNewRo && { code: hNewRo.code, status: hNewRo.status })

  const cExistingRo = await storeLock.createRoom(createReq)
  check('stale-room replay createRoom existing returns 200 result', cExistingRo?.replayed === true && cExistingRo?.room?.id === room3Id, cExistingRo?.room?.id)
  const cExistingRoConflict = await expectError(storeLock.createRoom({ ...createReq, title: 'DIFFERENT' }))
  check('stale-room createRoom existing same key different body 409', cExistingRoConflict instanceof HubError && cExistingRoConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && cExistingRoConflict.status === 409, cExistingRoConflict && { code: cExistingRoConflict.code, status: cExistingRoConflict.status })
  const cTombRo = await expectError(storeLock.createRoom({ workspaceId: 'ws1', title: 'M7 L301 tomb', requestId: 'm7-create-tomb' }))
  check('stale-room createRoom tombstone returns 410 STALE', cTombRo instanceof HubError && cTombRo.code === ErrorCodes.STALE && cTombRo.status === 410, cTombRo && { code: cTombRo.code, status: cTombRo.status })
  const cNewRo = await expectError(storeLock.createRoom({ workspaceId: 'ws1', title: 'M7 L301 new', requestId: 'm7-create-new-ro' }))
  check('stale-room new createRoom still blocked by write gate (410 STALE)', cNewRo instanceof HubError && cNewRo.code === ErrorCodes.STALE && cNewRo.status === 410, cNewRo && { code: cNewRo.code, status: cNewRo.status })
  const mExistingRo = await storeLock.addMember(room3Id, addReq, { requestId: 'm7-add-alive' })
  check('stale-room replay addMember existing returns 200 result', mExistingRo?.replayed === true && mExistingRo?.member?.id === member3.id, mExistingRo?.member?.id)
  const mExistingRoConflict = await expectError(storeLock.addMember(room3Id, { ...addReq, name: 'DIFFERENT' }, { requestId: 'm7-add-alive' }))
  check('stale-room addMember existing same key different body 409', mExistingRoConflict instanceof HubError && mExistingRoConflict.code === ErrorCodes.IDEMPOTENCY_CONFLICT && mExistingRoConflict.status === 409, mExistingRoConflict && { code: mExistingRoConflict.code, status: mExistingRoConflict.status })
  const mTombRo = await expectError(storeLock.addMember(roomId, { definitionId: 'dsh-implementer', name: 'm7 tomb member' }, { requestId: 'm7-add-tomb' }))
  check('stale-room addMember tombstone returns 410 STALE', mTombRo instanceof HubError && mTombRo.code === ErrorCodes.STALE && mTombRo.status === 410, mTombRo && { code: mTombRo.code, status: mTombRo.status })
  const mNewRo = await expectError(storeLock.addMember(room3Id, addReq, { requestId: 'm7-add-new-ro' }))
  check('stale-room new addMember still blocked by write gate (410 STALE)', mNewRo instanceof HubError && mNewRo.code === ErrorCodes.STALE && mNewRo.status === 410, mNewRo && { code: mNewRo.code, status: mNewRo.status })

  // Six-write-route replays stay allowed on a stale room (write gate still
  // blocks new writes); see L-309 / L-329.
  const dTermRo = await storeLock.disconnectMember(room3Id, member3.id, { requestId: 'm7-disconnect-1' })
  check('stale-room replay disconnectMember returns 200 result', dTermRo?.replayed === true && dTermRo?.member?.id === member3.id, dTermRo?.replayed)
  const pMsgRo = await storeLock.postMessage(msgRoom.id, { text: 'm7 replay message', mentions: [], requestId: 'm7-msg-1' })
  check('stale-room replay postMessage returns 200 result', pMsgRo?.replayed === true && !!pMsgRo?.message?.id, pMsgRo?.replayed)
  const pTurnsRo = await storeLock.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'run once', requestId: 'm7-turn-1',
  })
  check('stale-room replay postTurns returns 200 result', pTurnsRo?.replayed === true && !!pTurnsRo?.turn?.id, pTurnsRo?.replayed)
  const rRiskRo = await storeLock.confirmRisk(room3Id, { kind: 'parallel' }, { requestId: 'm7-risk-1' })
  check('stale-room replay confirmRisk returns 200 result', rRiskRo?.replayed === true && rRiskRo?.riskConfirmations?.parallel === true, rRiskRo?.replayed)
  const pApprovalRo = await storeLock.decideApproval(room3Id, approvalId, { decision: 'allow-once', requestId: 'm7-approval-1' })
  check('stale-room replay decideApproval returns 200 result', pApprovalRo?.approval?.id === approvalId && pApprovalRo?.approval?.status === 'allowed', pApprovalRo?.approval?.status)
  const hbTermRo = await storeLock.beginHandoff(roomId, handoffFields('m7-handoff-500', 'B500'))
  check('stale-room replay beginHandoff terminal returns 200 result', hbTermRo?.replayed === true && hbTermRo?.handoff?.id === '11111111-1111-4111-8111-000000000500', hbTermRo?.replayed)
  const hbTombRo = await storeLock.beginHandoff(roomId, tombFields)
  check('stale-room replay beginHandoff tombstone returns 200 result', hbTombRo?.replayed === true && hbTombRo?.handoff?.id === '11111111-1111-4111-8111-000000000000', hbTombRo?.replayed)
  const pMsgConflictRo = await expectError(storeLock.postMessage(msgRoom.id, { text: 'DIFFERENT', mentions: [], requestId: 'm7-msg-1' }))
  check('stale-room postMessage same key different body 409', pMsgConflictRo instanceof HubError && pMsgConflictRo.code === ErrorCodes.IDEMPOTENCY_CONFLICT && pMsgConflictRo.status === 409, pMsgConflictRo && { code: pMsgConflictRo.code, status: pMsgConflictRo.status })
  const hbNewRo = await expectError(storeLock.beginHandoff(room2Id, handoffFields('m7-new-handoff-begin-ro', 'BN')))
  check('stale-room new beginHandoff still blocked by write gate (410 STALE)', hbNewRo instanceof HubError && hbNewRo.code === ErrorCodes.STALE && hbNewRo.status === 410, hbNewRo && { code: hbNewRo.code, status: hbNewRo.status })

  const afterStale = await dirDigest(dataDir)
  check('stale-room replays do not write to dataDir', beforeStale === afterStale)

  // New writes on stale rooms: routes that call assertRoomWritable(cancelOnStale)
  // cancel queued turns before rejecting (that is a write, so checked after the
  // replay no-write digest).
  const pMsgNewRo = await expectError(storeLock.postMessage(msgRoom.id, { text: 'new', mentions: [], requestId: 'm7-new-msg-ro' }))
  check('stale-room new postMessage still blocked by write gate (410 STALE)', pMsgNewRo instanceof HubError && pMsgNewRo.code === ErrorCodes.STALE && pMsgNewRo.status === 410, pMsgNewRo && { code: pMsgNewRo.code, status: pMsgNewRo.status })
  const pTurnsNewRo = await expectError(storeLock.postTurns(turnRoom.id, {
    kind: 'execution', targetMemberIds: [turnMember.id], mode: 'serial', text: 'new', requestId: 'm7-new-turn-ro',
  }))
  check('stale-room new postTurns still blocked by write gate (410 STALE)', pTurnsNewRo instanceof HubError && pTurnsNewRo.code === ErrorCodes.STALE && pTurnsNewRo.status === 410, pTurnsNewRo && { code: pTurnsNewRo.code, status: pTurnsNewRo.status })
  const rRiskNewRo = await expectError(storeLock.confirmRisk(room3Id, { kind: 'parallel' }, { requestId: 'm7-new-risk-ro' }))
  check('stale-room new confirmRisk still blocked by write gate (410 STALE)', rRiskNewRo instanceof HubError && rRiskNewRo.code === ErrorCodes.STALE && rRiskNewRo.status === 410, rRiskNewRo && { code: rRiskNewRo.code, status: rRiskNewRo.status })
  const pApprovalNewRo = await expectError(storeLock.decideApproval(room3Id, approvalId, { decision: 'allow-once', requestId: 'm7-new-approval-ro' }))
  check('stale-room new decideApproval still blocked by write gate (410 STALE)', pApprovalNewRo instanceof HubError && pApprovalNewRo.code === ErrorCodes.STALE && pApprovalNewRo.status === 410, pApprovalNewRo && { code: pApprovalNewRo.code, status: pApprovalNewRo.status })

  // L-329 design check: stale missing-dir rooms still allow disconnecting a
  // member (server passes allowStale:true); a corrupted/oversized (state.readonly)
  // room rejects it with 410 ROOM_READONLY.
  const dNewRo = await storeLock.disconnectMember(room3Id, member3.id, { requestId: 'm7-new-disconnect-ro' })
  check('stale-room new disconnectMember is allowed (design allows stale disconnect)', dNewRo?.member?.id === member3.id && dNewRo?.replayed !== true, dNewRo?.replayed)
  const roState = storeLock.requireState(room3Id)
  roState.readonly = { reason: 'corrupt-room', message: 'room data corrupt, read-only' }
  const dReadonly = await expectError(storeLock.disconnectMember(room3Id, member3.id, { requestId: 'm7-new-disconnect-readonly' }))
  check('read-only (corrupt) room new disconnect blocked (410 ROOM_READONLY)', dReadonly instanceof HubError && dReadonly.code === ErrorCodes.ROOM_READONLY && dReadonly.status === 410, dReadonly && { code: dReadonly.code, status: dReadonly.status })
  roState.readonly = null

  await storeB.close()
  await storeLock.close()
} finally {
  await rm(dataDir, { recursive: true, force: true })
  await rm(wsPath, { recursive: true, force: true })
}

console.log(`\nM7 L-301/L-309 replay acceptance: ${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log(JSON.stringify(failures, null, 2))
  process.exitCode = 1
}
