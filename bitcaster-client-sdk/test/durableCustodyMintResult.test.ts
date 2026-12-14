import { d4OracleContext, d4ConditionalKeyset, D4_CONDITION } from './support/d4OracleFixture.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  OutputData,
  MintOperationError,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type Proof,
  type MintKeys,
} from '@cashu/cashu-ts'
import {
  applyDurableCustodyTransaction,
  isDurableCustodyProofReservationActive,
  deriveDurableCustodyScopeId,
  prepareDurableCustodyExactArtifact,
  createDurableCustodyArtifactReference,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyScopeState,
} from '../src/durableCustody.ts'
import {
  prepareDurableCustodyAuthenticatedTerminalMintRejection,
  prepareDurableCustodyMintOperationAuthority,
  prepareDurableCustodyVerifiedMintResult,
  verifyDurableCustodyExactMintProofResult,
  readDurableCustodyVerifiedMintResult,
  readDurableCustodyAuthenticatedTerminalMintRejection,
  readDurableCustodyVerifiedLosingMintRejection,
  reconcileDurableCustodyAuthenticatedTerminalMintRejection,
  stageDurableCustodyPreparedMintResult,
  DurableCustodyMeltUnderpaymentError,
} from '../src/durableCustodyMintResult.ts'
import { serializeDurableCustodyOutput } from '../src/durableCustodyProofOperation.ts'
import {
  addDurableWalletProofTransitionMetadata,
  createDurableWalletProofTransition,
} from '../src/durableWalletProofTransition.ts'
import {
  redeemOutcomeLegWithOperation,
  type AuthenticatedCtfRedeemTerminalEvidence,
} from '../src/ctfRedeem.ts'
import type {
  CtfPrepareProofOperationInput,
  CtfProofOperationCompletion,
  CtfProofOperationRecord,
  CtfProofOperationStore,
} from '../src/ctfSplit.ts'
import {
  bindDurableCustodyProofOperation,
  createDurableCustodyProofOperation,
} from '../src/durableCustodyProofOperationRecord.ts'
import { FaultInjectingDurableCustodyAdapter } from './support/faultInjectingDurableCustodyAdapter.ts'

const MINT_URL = 'https://mint.example'
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7])
const KEYS = { '1': bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)) }
const KEYSET_ID = deriveKeysetId(KEYS)
const MSAT_KEYSET_ID = deriveKeysetId(KEYS, { unit: 'msat', versionByte: 1 })
const scopeInput = {
  scopeKind: 'condition-inventory' as const,
  conditionId: 'condition-1',
  inventoryAccountId: 'condition:condition-1',
  normalizedMint: MINT_URL,
  unit: 'sat' as const,
}
const SCOPE = { ...scopeInput, scopeId: deriveDurableCustodyScopeId(scopeInput) }
const MELT_SCOPE_INPUT = { ...scopeInput, unit: 'msat' as const }
const MELT_SCOPE = { ...MELT_SCOPE_INPUT, scopeId: deriveDurableCustodyScopeId(MELT_SCOPE_INPUT) }
const OWNER: DurableCustodyOwnerAuthorization = {
  incarnationId: 'wallet-service-1',
  fencingEpoch: 1,
  observedAtMs: 10,
}

test('binds, verifies, stages, and restores exact persisted output proofs', () => {
  const prepared = preparedSend('send:1')
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState())
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, prepared.record, prepared.artifacts),
  )
  const record = adapter.readOperation()!
  const result = prepareDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: prepared.exactAuthority,
    result: { keep: [proofForOutput(prepared.output)] },
  })
  adapter.run((transaction) =>
    stageDurableCustodyPreparedMintResult({
      transaction,
      record,
      prepared: result,
      authorization: OWNER,
    }),
  )
  const staged = adapter.readOperation()!
  const persisted = adapter
    .readArtifacts()
    .find(
      ({ reference }) => reference.artifactId === staged.operation.result.exactResult!.artifactId,
    )!
  const recovered = readDurableCustodyVerifiedMintResult({
    record: staged,
    exactAuthority: prepared.exactAuthority,
    exactResult: persisted.artifact,
  })

  assert.equal(result.proofs[0]!.dleqState, 'verified')
  assert.deepEqual(recovered.selectedSuccessorProofIds, result.selectedSuccessorProofIds)
  assert.equal(recovered.resultFingerprint, result.resultFingerprint)
})

test('rejects a foreign output, absent DLEQ, and a changed authority', () => {
  const prepared = preparedSend('send:2')
  const foreign = OutputData.createSingleData(1, KEYSET_ID, 'foreign-secret', 13n)
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { keep: [proofForOutput(foreign)] },
      }),
    /differs from its persisted output/,
  )

  const withoutDleq = { ...proofForOutput(prepared.output), dleq: undefined }
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { keep: [withoutDleq] },
      }),
    /differs from its persisted output/,
  )

  const foreignEphemeralKey = {
    ...proofForOutput(prepared.output),
    p2pk_e: `02${'3'.repeat(64)}`,
  }
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { keep: [foreignEphemeralKey] },
      }),
    /differs from its persisted output/,
  )

  const changed = prepareDurableCustodyMintOperationAuthority({
    operation: { ...prepared.operation, operationId: 'foreign-operation' },
    keysets: prepared.authority.keysets,
  })
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: changed.exactAuthority,
        result: { keep: [proofForOutput(prepared.output)] },
      }),
    /artifact does not match its exact reference/,
  )
})

test('requires the exact input and output keyset authority', () => {
  const prepared = preparedSend('send:3')
  assert.throws(
    () =>
      prepareDurableCustodyMintOperationAuthority({
        operation: prepared.operation,
        keysets: [],
      }),
    /keyset authority is incomplete/,
  )
  assert.throws(
    () =>
      prepareDurableCustodyMintOperationAuthority({
        operation: prepared.operation,
        keysets: [{ ...prepared.authority.keysets[0]!, keys: { '1': `02${'1'.repeat(64)}` } }],
      }),
    /keyset identity is invalid/,
  )
})

test('wallet mint verifies and restores exact msat outputs without predecessor proofs', () => {
  const prepared = preparedMint('mint:1')
  const adapter = new FaultInjectingDurableCustodyAdapter({ ...scopeState(), scope: MELT_SCOPE })
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, prepared.record, prepared.artifacts),
  )
  const record = adapter.readOperation()!
  const verified = prepareDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: prepared.exactAuthority,
    result: { receive: [proofForOutput(prepared.output, MSAT_KEYSET_ID)] },
  })
  adapter.run((transaction) =>
    stageDurableCustodyPreparedMintResult({
      transaction,
      record,
      prepared: verified,
      authorization: OWNER,
    }),
  )
  const restored = readDurableCustodyVerifiedMintResult({
    record: adapter.readOperation()!,
    exactAuthority: prepared.exactAuthority,
    exactResult: verified.exactResult,
  })
  assert.equal(restored.proofs.length, 1)
  assert.equal(restored.proofs[0]!.dleqState, 'verified')
  assert.equal(restored.proofs[0]!.group, 'receive')
  assert.equal(restored.resultFingerprint, verified.resultFingerprint)
})

test('wallet mint rejects foreign outputs and missing or invalid DLEQ', () => {
  const prepared = preparedMint('mint:invalid-result')
  const proof = proofForOutput(prepared.output, MSAT_KEYSET_ID)
  for (const invalid of [
    proofForOutput(OutputData.createSingleData(1, MSAT_KEYSET_ID, 'foreign', 13n), MSAT_KEYSET_ID),
    { ...proof, dleq: undefined },
    { ...proof, dleq: { ...proof.dleq!, e: '0'.repeat(64) } },
  ]) {
    assert.throws(() =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { receive: [invalid] },
      }),
    )
  }
})

test('wallet mint input exemption does not permit empty swaps or input-bearing mints', () => {
  const prepared = preparedMint('mint:invalid-authority')
  const proof = proofForOutput(prepared.output, MSAT_KEYSET_ID)
  for (const operation of [
    { ...prepared.operation, inputs: [proof] },
    { ...prepared.operation, outputs: { receive: [] } },
    { ...prepared.operation, kind: 'wallet-send' as const },
    { ...prepared.operation, kind: 'wallet-receive' as const },
    { ...prepared.operation, kind: 'wallet-melt' as const },
  ]) {
    assert.throws(
      () =>
        prepareDurableCustodyMintOperationAuthority({
          operation,
          keysets: prepared.authority.keysets,
        }),
      /operation kind is unsupported/,
    )
  }
})

test('accepts an exact CTF range refund as a mint-verified operation', () => {
  const prepared = preparedSend('refund:1')
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation: { ...prepared.operation, kind: 'ctf-range-refund' },
    keysets: prepared.authority.keysets,
  })

  assert.equal(authority.authority.operation.kind, 'ctf-range-refund')
  assert.equal(authority.facts.binding.stage, 'ctf-range-refund')
})

test('accepts and verifies an exact CTF split operation', () => {
  const send = preparedSend('ctf-split:1')
  const operation = { ...send.operation, kind: 'ctf-split' as const }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: send.authority.keysets,
  })
  const record = createDurableCustodyProofOperation({
    scope: SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/ctf/convert',
      idempotencyKey: operation.operationId,
      requestBody: authority.exactRequest,
      output: authority.exactOutput,
      privateMaterial: authority.exactAuthority,
    },
  })
  const result = prepareDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: authority.exactAuthority,
    result: { keep: [proofForOutput(send.output)] },
  })

  assert.equal(authority.facts.binding.stage, 'ctf-split')
  assert.equal(result.proofs.length, 1)
})

test('reconciles exact authenticated CTF redeem rejection without successors', async () => {
  const prepared = preparedCtfRedeem('redeem:losing')
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState())
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, prepared.record, prepared.artifacts),
  )
  const rejection = prepareDurableCustodyAuthenticatedTerminalMintRejection({
    record: adapter.readOperation()!,
    exactAuthority: prepared.exactAuthority,
    evidence: await captureTerminalRedeemEvidence(prepared.operation.operationId, MINT_URL),
  })
  adapter.run((transaction) =>
    applyDurableCustodyTransaction(
      transaction,
      {
        scope: SCOPE,
        owner: OWNER,
        operationRows: [
          {
            operationId: prepared.record.operation.operationId,
            expectedRevision: adapter.readOperation()!.revision,
          },
        ],
      },
      (selected) =>
        reconcileDurableCustodyAuthenticatedTerminalMintRejection({
          transaction: selected,
          record: adapter.readOperation()!,
          prepared: rejection,
          authorization: OWNER,
        }),
    ),
  )
  const terminal = adapter.readOperation()!

  assert.equal(terminal.operation.state, 'aborted')
  assert.equal(terminal.operation.result.state, 'none')
  assert.equal(terminal.operation.terminalMintRejection?.code, 13015)
  assert.equal(terminal.operation.terminalMintRejection?.predecessorDisposition, 'retain')
  assert.equal(rejection.authority.predecessorDisposition, 'retain')
  assert.deepEqual(terminal.operation.terminalMintRejection?.selectedSuccessorProofIds, [])
  assert.equal(terminal.operation.proofStorage.lineage.successorAdmission, null)
  assert.equal(isDurableCustodyProofReservationActive(terminal), false)

  const revision = terminal.revision
  adapter.run((transaction) =>
    reconcileDurableCustodyAuthenticatedTerminalMintRejection({
      transaction,
      record: terminal,
      prepared: rejection,
      authorization: OWNER,
    }),
  )
  assert.equal(adapter.readOperation()?.revision, revision)
})

test('raw terminal admission cannot replace the frozen intended registration', async () => {
  const prepared = preparedCtfRedeem('redeem:frozen-authority')
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState())
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, prepared.record, prepared.artifacts),
  )
  const record = adapter.readOperation()!
  const rejection = prepareDurableCustodyAuthenticatedTerminalMintRejection({
    record,
    exactAuthority: prepared.exactAuthority,
    evidence: await captureTerminalRedeemEvidence(prepared.operation.operationId, MINT_URL),
  })
  const changed = JSON.parse(JSON.stringify(rejection.authority))
  changed.losingAuthority.resolution.registered.oracles[0].announcementIdentity = '11'.repeat(32)
  const exactRejection = prepareDurableCustodyExactArtifact(changed)
  assert.throws(
    () =>
      adapter.run((transaction) =>
        applyDurableCustodyTransaction(
          transaction,
          {
            scope: SCOPE,
            owner: OWNER,
            operationRows: [
              { operationId: record.operation.operationId, expectedRevision: record.revision },
            ],
          },
          (selected) =>
            selected.reconcileAuthenticatedTerminalMintRejection!({
              operationId: record.operation.operationId,
              expectedRevision: record.revision,
              authorization: OWNER,
              rejectionHandle: 'foreign-context',
              rejectionFingerprint: exactRejection.fingerprint,
              exactRejection,
              code: 13015,
              predecessorDisposition: 'retain',
            }),
        ),
      ),
    /frozen intended registration/,
  )
  assert.equal(adapter.readOperation()!.operation.state, 'dispatch-intent')
  assert.equal(isDurableCustodyProofReservationActive(adapter.readOperation()!), true)
})

test('persisted code-only refusal remains history and full losing context reverifies after reload', async () => {
  const prepared = preparedCtfRedeem('redeem:historical-reload')
  const adapter = new FaultInjectingDurableCustodyAdapter(scopeState())
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, prepared.record, prepared.artifacts),
  )
  const rejection = prepareDurableCustodyAuthenticatedTerminalMintRejection({
    record: adapter.readOperation()!,
    exactAuthority: prepared.exactAuthority,
    evidence: await captureTerminalRedeemEvidence(prepared.operation.operationId, MINT_URL),
  })
  adapter.run((transaction) =>
    reconcileDurableCustodyAuthenticatedTerminalMintRejection({
      transaction,
      record: adapter.readOperation()!,
      prepared: rejection,
      authorization: OWNER,
    }),
  )
  const record = JSON.parse(JSON.stringify(adapter.readOperation()))
  const exactRejection = prepareDurableCustodyExactArtifact(
    JSON.parse(JSON.stringify(rejection.authority)),
  )
  assert.equal(
    readDurableCustodyVerifiedLosingMintRejection({
      record,
      exactRejection,
      exactAuthority: prepared.exactAuthority,
    }).losingAuthority.resolution.evidence.resolvedOutcome,
    'YES',
  )
  const { losingAuthority: _losing, ...history } = rejection.authority
  const historical = prepareDurableCustodyExactArtifact(history)
  const terminal = record.operation.terminalMintRejection
  terminal.rejectionFingerprint = historical.fingerprint
  terminal.exactRejection = createDurableCustodyArtifactReference(
    terminal.exactRejection.artifactId,
    historical,
  )
  assert.equal(
    readDurableCustodyAuthenticatedTerminalMintRejection({ record, exactRejection: historical })
      .code,
    13015,
  )
  assert.throws(
    () =>
      readDurableCustodyVerifiedLosingMintRejection({
        record,
        exactRejection: historical,
        exactAuthority: prepared.exactAuthority,
      }),
    /no verified losing authority/,
  )
  assert.equal(record.operation.exactRequest.inputProofIds.length, 1)
})

test('rejects foreign terminal mint rejections and leaves unknown failures active', async () => {
  const redeem = preparedCtfRedeem('redeem:strict')
  const send = preparedSend('send:not-redeem')
  const evidence = await captureTerminalRedeemEvidence(redeem.operation.operationId, MINT_URL)
  const sendEvidence = await captureTerminalRedeemEvidence('redeem:foreign', MINT_URL)
  const foreignMintEvidence = await captureTerminalRedeemEvidence(
    redeem.operation.operationId,
    'https://foreign-mint.example',
  )
  assert.throws(
    () =>
      prepareDurableCustodyAuthenticatedTerminalMintRejection({
        record: redeem.record,
        exactAuthority: redeem.exactAuthority,
        evidence: {
          transportProvenance: 'authenticated-mint-transport',
          rejectionBody: { code: 13014 },
        } as unknown as AuthenticatedCtfRedeemTerminalEvidence,
      }),
    /terminal evidence is invalid/,
  )
  assert.throws(
    () =>
      prepareDurableCustodyAuthenticatedTerminalMintRejection({
        record: redeem.record,
        exactAuthority: redeem.exactAuthority,
        evidence: new Error(
          'transport failed',
        ) as unknown as AuthenticatedCtfRedeemTerminalEvidence,
      }),
    /terminal evidence is invalid/,
  )
  assert.throws(
    () =>
      prepareDurableCustodyAuthenticatedTerminalMintRejection({
        record: send.record,
        exactAuthority: send.exactAuthority,
        evidence,
      }),
    /only valid for CTF redeem/,
  )
  assert.throws(
    () =>
      prepareDurableCustodyAuthenticatedTerminalMintRejection({
        record: redeem.record,
        exactAuthority: redeem.exactAuthority,
        evidence: sendEvidence,
      }),
    /transport authority is foreign/,
  )
  assert.throws(
    () =>
      prepareDurableCustodyAuthenticatedTerminalMintRejection({
        record: redeem.record,
        exactAuthority: redeem.exactAuthority,
        evidence: foreignMintEvidence,
      }),
    /transport authority is foreign/,
  )
  assert.equal(redeem.record.operation.state, 'dispatch-intent')
  assert.equal(isDurableCustodyProofReservationActive(redeem.record), true)
})

test('accepts and verifies an exact wallet receive operation', () => {
  const send = preparedSend('receive:1')
  const operation = {
    ...send.operation,
    kind: 'wallet-receive' as const,
    metadata: addDurableWalletProofTransitionMetadata(
      { unit: 'sat' },
      createDurableWalletProofTransition({
        inputSource: 'wallet',
        plannedOutputLabels: ['keep'],
        resultGroups: { keep: { kind: 'wallet', asset: 'regular', reservedBy: null } },
      }),
    ),
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: send.authority.keysets,
  })
  const record = createDurableCustodyProofOperation({
    scope: SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/swap',
      idempotencyKey: operation.operationId,
      requestBody: authority.exactRequest,
      output: authority.exactOutput,
      privateMaterial: authority.exactAuthority,
    },
  })
  const result = prepareDurableCustodyVerifiedMintResult({
    record,
    exactAuthority: authority.exactAuthority,
    result: { keep: [proofForOutput(send.output)] },
  })

  assert.equal(authority.authority.operation.kind, 'wallet-receive')
  assert.equal(authority.facts.binding.stage, 'receive')
  assert.equal(result.proofs.length, 1)
})

test('accepts wallet-melt change as an ordered prefix and rejects foreign or excess change', () => {
  const prepared = preparedMelt('melt:prefix', 2)
  const first = proofForMeltChange('melt:prefix', 0)
  const result = prepareDurableCustodyVerifiedMintResult({
    record: prepared.record,
    exactAuthority: prepared.exactAuthority,
    result: { change: [first] },
  })

  assert.equal(prepared.authority.operation.kind, 'wallet-melt')
  assert.equal(prepared.facts.binding.stage, 'send')
  assert.equal(prepared.record.operation.proofStorage.lineage.successorAdmissionMode, 'subset')
  assert.equal(result.proofs.length, 1)
  assert.deepEqual(result.selectedSuccessorProofIds, [result.proofs[0]!.material.proofId])

  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: {
          change: [
            first,
            proofForMeltChange('melt:prefix', 1),
            proofForMeltChange('melt:prefix', 2),
          ],
        },
      }),
    /custody mint proof count is invalid|exceeds its planned prefix/,
  )
  const foreign = proofForOutput(
    OutputData.createSingleData(1, KEYSET_ID, 'foreign-melt-change', 19n),
  )
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { change: [foreign] },
      }),
    /wallet proof result does not match a planned output/,
  )
})

test('accepts a wallet-melt with no planned or returned change', () => {
  const prepared = preparedMelt('melt:no-change', 0)
  const result = prepareDurableCustodyVerifiedMintResult({
    record: prepared.record,
    exactAuthority: prepared.exactAuthority,
    result: { change: [] },
  })

  assert.equal(prepared.facts.verification.hasOutputs, false)
  assert.deepEqual(result.proofs, [])
  assert.deepEqual(result.selectedSuccessorProofIds, [])
})

test('a new approved melt with no planned change still checks its debit', () => {
  // Four 1 msat inputs against a 2 msat approved debit leave 2 msat that no blank output can return.
  const prepared = preparedMelt('melt:no-blanks', 0, {
    inputCount: 4,
    approval: { quoteAmountMsat: 1, feeReserveMsat: 1 },
  })
  assert.equal(prepared.facts.verification.hasOutputs, false)
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record: prepared.record,
        exactAuthority: prepared.exactAuthority,
        result: { change: [] },
      }),
    DurableCustodyMeltUnderpaymentError,
  )
})

test('melt change below the approved debit is an underpayment, also when it is not empty', () => {
  // Four 1 msat inputs pay 1 msat with a 1 msat fee reserve, so at least 2 msat return.
  const prepared = preparedMelt('melt:debit', 2, {
    inputCount: 4,
    approval: { quoteAmountMsat: 1, feeReserveMsat: 1 },
  })
  const verify = (change: Proof[]) =>
    prepareDurableCustodyVerifiedMintResult({
      record: prepared.record,
      exactAuthority: prepared.exactAuthority,
      result: { change },
    })
  const exact = verify([proofForMeltChange('melt:debit', 0), proofForMeltChange('melt:debit', 1)])
  assert.equal(exact.proofs.length, 2)

  for (const change of [[], [proofForMeltChange('melt:debit', 0)]]) {
    assert.throws(
      () => verify(change),
      (error: unknown) => {
        assert.ok(error instanceof DurableCustodyMeltUnderpaymentError, String(error))
        assert.deepEqual(
          {
            inputAmount: error.inputAmount,
            approvedDebit: error.approvedDebit,
            returnedChange: error.returnedChange,
          },
          { inputAmount: 4, approvedDebit: 2, returnedChange: change.length },
        )
        return true
      },
    )
  }
})

test('a melt result staged under the earlier change rule still reads back', () => {
  const approval = { quoteAmountMsat: 1, feeReserveMsat: 1 }
  const melt = preparedMelt('melt:staged', 2, { inputCount: 4, approval })
  const short = [proofForMeltChange('melt:staged', 0)]
  const adapter = new FaultInjectingDurableCustodyAdapter({ ...scopeState(), scope: MELT_SCOPE })
  adapter.run((transaction) =>
    bindDurableCustodyProofOperation(transaction, melt.record, melt.artifacts),
  )
  const record = adapter.readOperation()!
  assert.throws(
    () =>
      prepareDurableCustodyVerifiedMintResult({
        record,
        exactAuthority: melt.exactAuthority,
        result: { change: short },
      }),
    DurableCustodyMeltUnderpaymentError,
  )
  // Earlier versions refused only empty change, so they staged this short
  // change. The same melt without an approval still has that rule.
  const legacy = preparedMelt('melt:staged', 2, { inputCount: 4 })
  const earlier = prepareDurableCustodyVerifiedMintResult({
    record: legacy.record,
    exactAuthority: legacy.exactAuthority,
    result: { change: short },
  })
  adapter.run((transaction) =>
    stageDurableCustodyPreparedMintResult({
      transaction,
      record,
      prepared: earlier,
      authorization: OWNER,
    }),
  )
  const restored = readDurableCustodyVerifiedMintResult({
    record: adapter.readOperation()!,
    exactAuthority: melt.exactAuthority,
    exactResult: earlier.exactResult,
  })
  assert.deepEqual(
    restored.proofs.map(({ proof }) => proof.secret),
    short.map(({ secret }) => secret),
  )
})

test('a melt saved without an approved debit keeps its earlier change rule', () => {
  const prepared = preparedMelt('melt:legacy', 2, { inputCount: 4 })
  const verify = (change: Proof[]) =>
    prepareDurableCustodyVerifiedMintResult({
      record: prepared.record,
      exactAuthority: prepared.exactAuthority,
      result: { change },
    })
  assert.equal(verify([proofForMeltChange('melt:legacy', 0)]).proofs.length, 1)
  assert.throws(() => verify([]), /custody melt fee reserve is missing/)
})

test('rejects a full-length V3 proof before durable custody result admission', () => {
  const prepared = preparedSend('send:bls')
  const proof = { ...proofForOutput(prepared.output), id: `02${'ab'.repeat(32)}` }
  assert.throws(() =>
    prepareDurableCustodyVerifiedMintResult({
      record: prepared.record,
      exactAuthority: prepared.exactAuthority,
      result: { keep: [proof] },
    }),
  )
})

function preparedSend(
  operationId: string,
  fixture: { id: string; keys: Record<string, string>; proof: (output: OutputData) => Proof } = {
    id: KEYSET_ID,
    keys: KEYS,
    proof: proofForOutput,
  },
) {
  const input = OutputData.createSingleData(1, fixture.id, `input:${operationId}`, 7n)
  const output = OutputData.createSingleData(1, fixture.id, `output:${operationId}`, 11n)
  const operation = {
    operationId,
    kind: 'wallet-send' as const,
    mintUrl: MINT_URL,
    inputs: [fixture.proof(input)],
    outputs: { keep: [serializeDurableCustodyOutput(output)] },
    metadata: { unit: 'sat' },
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: [
      {
        canonicalMintUrl: MINT_URL,
        id: fixture.id,
        unit: 'sat',
        keys: fixture.keys,
        inputFeePpk: 0,
        finalExpiry: null,
        identity: { kind: 'regular' },
      },
    ],
  })
  const artifacts = {
    requestBody: authority.exactRequest,
    output: authority.exactOutput,
    privateMaterial: authority.exactAuthority,
  }
  const record = createDurableCustodyProofOperation({
    scope: SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/swap',
      idempotencyKey: operationId,
      ...artifacts,
    },
  })
  return { ...authority, artifacts, record, operation, output }
}

function preparedMint(operationId: string) {
  const output = OutputData.createSingleData(1, MSAT_KEYSET_ID, `mint:${operationId}`, 11n)
  const operation = {
    operationId,
    kind: 'wallet-mint' as const,
    mintUrl: MINT_URL,
    inputs: [],
    outputs: { receive: [serializeDurableCustodyOutput(output)] },
    metadata: { unit: 'msat' },
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: [
      {
        canonicalMintUrl: MINT_URL,
        id: MSAT_KEYSET_ID,
        unit: 'msat',
        keys: KEYS,
        inputFeePpk: 0,
        finalExpiry: null,
        identity: { kind: 'regular' },
      },
    ],
  })
  const artifacts = {
    requestBody: authority.exactRequest,
    output: authority.exactOutput,
    privateMaterial: authority.exactAuthority,
  }
  const record = createDurableCustodyProofOperation({
    scope: MELT_SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: MELT_SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/mint/bolt11',
      idempotencyKey: operationId,
      ...artifacts,
    },
  })
  return { ...authority, operation, record, artifacts, output }
}

function preparedMelt(
  operationId: string,
  outputCount: number,
  options: {
    readonly inputCount?: number
    readonly approval?: { readonly quoteAmountMsat: number; readonly feeReserveMsat: number }
  } = {},
) {
  const inputs = Array.from({ length: options.inputCount ?? 1 }, (_, index) =>
    OutputData.createSingleData(
      1,
      MSAT_KEYSET_ID,
      index === 0 ? `melt-input:${operationId}` : `melt-input:${operationId}:${index}`,
      7n + BigInt(index),
    ),
  )
  const outputs = Array.from({ length: outputCount }, (_, index) =>
    OutputData.createSingleData(
      0,
      MSAT_KEYSET_ID,
      `melt-output:${operationId}:${index}`,
      11n + BigInt(index),
    ),
  )
  const operation = {
    operationId,
    kind: 'wallet-melt' as const,
    mintUrl: MINT_URL,
    inputs: inputs.map((input) => proofForOutput(input, MSAT_KEYSET_ID)),
    outputs: { change: outputs.map(serializeDurableCustodyOutput) },
    metadata: addDurableWalletProofTransitionMetadata(
      { unit: 'msat' },
      createDurableWalletProofTransition({
        inputSource: 'wallet',
        plannedOutputLabels: ['change'],
        resultGroups: { change: { kind: 'wallet', asset: 'regular', reservedBy: null } },
        resultCardinality: { change: 'prefix' },
      }),
    ),
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: [
      {
        canonicalMintUrl: MINT_URL,
        id: MSAT_KEYSET_ID,
        unit: 'msat',
        keys: KEYS,
        inputFeePpk: 0,
        finalExpiry: null,
        identity: { kind: 'regular' },
      },
    ],
    ...(options.approval === undefined ? {} : { applicationAuthority: options.approval }),
  })
  const artifacts = {
    requestBody: authority.exactRequest,
    output: authority.exactOutput,
    privateMaterial: authority.exactAuthority,
  }
  const record = createDurableCustodyProofOperation({
    scope: MELT_SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: MELT_SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/melt/bolt11',
      idempotencyKey: operationId,
      ...artifacts,
    },
  })
  return { ...authority, artifacts, record, operation, outputs }
}

function preparedCtfRedeem(operationId: string) {
  const send = preparedSend(operationId)
  const conditional = d4ConditionalKeyset(KEYS)
  const operation = {
    ...send.operation,
    kind: 'ctf-redeem' as const,
    inputs: send.operation.inputs.map((proof) => ({ ...proof, id: conditional.id })),
    metadata: {
      unit: 'sat',
      conditionId: D4_CONDITION,
      outcome: 'NO',
      outcomeSetId: 'NO',
      oracleWitness: '',
      oracleResolutionContext: d4OracleContext(),
      oracleInputKeysets: [conditional],
    },
  }
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation,
    keysets: [...send.authority.keysets, conditional],
  })
  const artifacts = {
    requestBody: authority.exactRequest,
    output: authority.exactOutput,
    privateMaterial: authority.exactAuthority,
  }
  const record = createDurableCustodyProofOperation({
    scope: SCOPE,
    operation,
    facts: authority.facts,
    inventoryAccountId: SCOPE.inventoryAccountId,
    exactBoundary: {
      method: 'POST',
      path: '/v1/redeem_outcome',
      idempotencyKey: operationId,
      ...artifacts,
    },
  })
  return { ...authority, artifacts, operation, record }
}

async function captureTerminalRedeemEvidence(
  operationId: string,
  mintUrl: string,
): Promise<AuthenticatedCtfRedeemTerminalEvidence> {
  let record: CtfProofOperationRecord | null = null
  let evidence: AuthenticatedCtfRedeemTerminalEvidence | null = null
  const store: CtfProofOperationStore = {
    getProofOperation: async () => record,
    prepareProofOperation: async (input: CtfPrepareProofOperationInput) => {
      record = { ...input, state: 'prepared', createdAt: 1, updatedAt: 1 }
      return record
    },
    markProofOperationCompleted: async (
      _operationId: string,
      _completion: CtfProofOperationCompletion,
    ) => {
      throw new Error('terminal rejection must not complete the operation')
    },
    markProofOperationFailed: async (_operationId, _message, terminalEvidence) => {
      evidence = terminalEvidence
      record = { ...record!, state: 'Failed', failureCode: 13015, updatedAt: 2 }
      return record
    },
  }
  const regularKeyset: MintKeys = {
    id: KEYSET_ID,
    unit: 'sat',
    active: true,
    input_fee_ppk: 0,
    keys: KEYS,
  }
  await redeemOutcomeLegWithOperation({
    mintUrl,
    operationId,
    wallet: {
      loadMint: async () => undefined,
      redeemOutcomeProofs: async () => {
        throw new MintOperationError(13015, 'oracle not attested')
      },
    },
    proofOperationStore: store,
    conditionId: D4_CONDITION,
    outcome: 'NO',
    outcomeSetId: 'NO',
    oracleResolutionContext: d4OracleContext('sat', mintUrl),
    oracleInputKeysets: [d4ConditionalKeyset(KEYS, 'sat', mintUrl)],
    unit: 'sat',
    oracleWitness: '',
    proofs: preparedCtfRedeem(operationId).operation.inputs,
    outcomeKeyset: { ...regularKeyset, id: d4ConditionalKeyset(KEYS).id },
    regularKeyset,
  })
  if (evidence === null) throw new Error('terminal redeem evidence was not captured')
  return evidence
}

function proofForOutput(output: OutputData, keysetId = KEYSET_ID): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    PRIVATE_KEY,
    KEYSET_ID,
  )
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), PRIVATE_KEY)
  return output.toProof(
    {
      id: keysetId,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    { id: keysetId, keys: KEYS },
  )
}

function proofForMeltChange(operationId: string, index: number): Proof {
  return proofForOutput(
    OutputData.createSingleData(
      1,
      MSAT_KEYSET_ID,
      `melt-output:${operationId}:${index}`,
      11n + BigInt(index),
    ),
    MSAT_KEYSET_ID,
  )
}

function scopeState(): DurableCustodyScopeState {
  return {
    schemaVersion: 1,
    scope: SCOPE,
    fencingEpoch: OWNER.fencingEpoch,
    owner: { incarnationId: OWNER.incarnationId, leaseExpiresAtMs: 1_000 },
    effectiveClock: { highWaterMarkMs: 0 },
  }
}

test('existing exact output owners verify received amount, keyset, secret, signature and DLEQ', () => {
  const prepared = preparedSend('pure-output-guard')
  const proof = proofForOutput(prepared.output)
  const base = { outputs: prepared.operation.outputs, keysets: prepared.authority.keysets }
  verifyDurableCustodyExactMintProofResult({ ...base, result: { keep: [proof] } })
  for (const altered of [
    { ...proof, amount: 2 },
    { ...proof, id: MSAT_KEYSET_ID },
    { ...proof, secret: 'foreign' },
    {
      ...proof,
      C: bytesToHex(secp256k1.getPublicKey(Uint8Array.from([...new Uint8Array(31), 2]), true)),
    },
    { ...proof, dleq: undefined },
  ])
    assert.throws(() =>
      verifyDurableCustodyExactMintProofResult({ ...base, result: { keep: [altered as Proof] } }),
    )
})
