import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  getAgoraxRunMappingByAgentSessionId,
  getAgoraxRunMappingByGatewaySessionId,
  patchAgoraxRunMapping,
  resolveHermesDaemonSessionLookup,
  upsertAgoraxRunMapping,
} from './agorax-run-mapping'

describe('agorax_run_mapping', () => {
  let dbPath = ''

  beforeEach(() => {
    dbPath = path.join(
      os.tmpdir(),
      `agorax-mapping-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
    )
  })

  afterEach(() => {
    try {
      fs.unlinkSync(dbPath)
    } catch {
      // ignore
    }
  })

  it('upserts and reads by agentSessionId', () => {
    const mapping = upsertAgoraxRunMapping(
      {
        agentSessionId: 'sess-a',
        turnId: 'turn-1',
        gatewaySessionId: 'gw-1',
        assignmentId: null,
        hermesRunId: null,
        bridgeKind: 'hermes-native',
        updatedAtUnixMs: 1000,
      },
      { dbPath },
    )
    expect(mapping.agentSessionId).toBe('sess-a')
    expect(
      getAgoraxRunMappingByAgentSessionId('sess-a', { dbPath })?.gatewaySessionId,
    ).toBe('gw-1')
  })

  it('patches hermesRunId for cancel after refresh', () => {
    upsertAgoraxRunMapping(
      {
        agentSessionId: 'sess-b',
        turnId: 'turn-2',
        gatewaySessionId: 'gw-2',
        assignmentId: null,
        hermesRunId: null,
        bridgeKind: 'hermes-native',
        updatedAtUnixMs: 1000,
      },
      { dbPath },
    )
    const patched = patchAgoraxRunMapping(
      'sess-b',
      { hermesRunId: 'run-99' },
      { dbPath },
    )
    expect(patched?.hermesRunId).toBe('run-99')
    expect(
      getAgoraxRunMappingByGatewaySessionId('gw-2', { dbPath })?.hermesRunId,
    ).toBe('run-99')
  })

  it('resolves daemon lookup to gateway id when Engine UUID diverged', () => {
    upsertAgoraxRunMapping(
      {
        agentSessionId: 'engine-uuid',
        turnId: null,
        gatewaySessionId: 'gateway-uuid',
        assignmentId: null,
        hermesRunId: null,
        bridgeKind: 'hermes-native',
        updatedAtUnixMs: 1000,
      },
      { dbPath },
    )
    const byEngine = resolveHermesDaemonSessionLookup('engine-uuid', {
      dbPath,
    })
    expect(byEngine.primarySessionId).toBe('gateway-uuid')
    expect(byEngine.candidateSessionIds).toEqual([
      'gateway-uuid',
      'engine-uuid',
    ])
    const byGateway = resolveHermesDaemonSessionLookup('gateway-uuid', {
      dbPath,
    })
    expect(byGateway.primarySessionId).toBe('gateway-uuid')
    expect(byGateway.candidateSessionIds[0]).toBe('gateway-uuid')
  })

  it('persists profileName and preserves it on null upsert (COALESCE)', () => {
    upsertAgoraxRunMapping(
      {
        agentSessionId: 'sess-prof',
        turnId: 'turn-1',
        gatewaySessionId: 'gw-prof',
        assignmentId: null,
        hermesRunId: null,
        profileName: 'architect',
        bridgeKind: 'hermes-native',
        updatedAtUnixMs: 1000,
      },
      { dbPath },
    )
    expect(
      resolveHermesDaemonSessionLookup('sess-prof', { dbPath }).mappedProfile,
    ).toBe('architect')

    // Subsequent upsert without profileName must keep existing profileName.
    upsertAgoraxRunMapping(
      {
        agentSessionId: 'sess-prof',
        turnId: 'turn-2',
        gatewaySessionId: 'gw-prof',
        assignmentId: null,
        hermesRunId: 'run-2',
        bridgeKind: 'hermes-native',
        updatedAtUnixMs: 2000,
      },
      { dbPath },
    )
    expect(
      resolveHermesDaemonSessionLookup('gw-prof', { dbPath }).mappedProfile,
    ).toBe('architect')

    // Patch can update/self-heal profileName.
    patchAgoraxRunMapping('sess-prof', { profileName: 'developer' }, { dbPath })
    expect(
      resolveHermesDaemonSessionLookup('sess-prof', { dbPath }).mappedProfile,
    ).toBe('developer')
  })
})
