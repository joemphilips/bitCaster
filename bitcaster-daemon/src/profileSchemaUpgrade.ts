import { createHash } from 'node:crypto'
import { access, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  captureProfileSchemaManifest,
  DAEMON_PROFILE_DATABASE,
  ProfileSchemaRefusalError,
  validateOpenProfileDatabase,
  withValidatedDaemonProfileReadSnapshot,
  type ProfileSchemaManifest,
  type ProfileSchemaMarker,
} from './profileSchema.ts'
import {
  FINAL_PROFILE_APPLICATION_ID,
  FINAL_PROFILE_SCHEMA_MARKERS,
  FINAL_PROFILE_SCHEMA_SQL,
  MELT_FAILURE_ANSWER_SCHEMA,
  MELT_SCHEMA,
  ONCHAIN_SCHEMA,
  ROLL_SCHEMA,
  ABORT_REASON_SCHEMA,
  FINAL_PROFILE_SCHEMA_VERSION,
  getFinalProfileSchemaManifest,
  profileSchemaMarkerTableSql,
} from './profileSchemaManifest.ts'

/**
 * Forward-only profile schema upgrade (ADR-037 amendment of 2026-11-13,
 * decision 6). Version 17 adds the one-step order journal states
 * `order-requested` and `order-request-rejected`. The journal table has a
 * STRICT `CHECK` on the state and on the capability reference, so the upgrade
 * rebuilds that table. The profile marker admits exactly one version, so the
 * upgrade rebuilds it too. Every stored row keeps its values; a release 4 record
 * in `capability-requested`, `capability-bound`, `order-submitted` or
 * `submission-rejected` keeps its old-route recovery. An older binary cannot
 * open a version 17 profile.
 */
export const RELEASE_5A_PROFILE_SCHEMA_VERSION = 16
/** The frozen manifest digest of every version 16 profile (release 4 and 5a). */
export const RELEASE_5A_PROFILE_SCHEMA_MANIFEST_DIGEST =
  'f223b7f46405480d620fc6a6e270279442b6f0b5d0bef4645a8a521701ad2d9f'

const RANGE_PREPARATIONS_TABLE = 'daemon_ctf_range_preparations'
const OUTGOING_TRANSFERS_TABLE = 'daemon_outgoing_cashu_transfers'
// Version 20 adds this state to three CHECKs of the outgoing transfer table,
// and the melt failure answer column (MELT_FAILURE_ANSWER_SCHEMA).
const REFUSED_STATE = ", 'refused'"
const MARKER_TRIGGERS = [
  'profile_schema_marker_no_update',
  'profile_schema_marker_no_delete',
] as const

// The version 16 lifecycle CHECK and capability pairing CHECK, exactly as stored.
const RELEASE_5A_LIFECYCLE_CHECK = `lifecycle_state IN (
        'prepared', 'capability-requested', 'capability-bound',
        'order-submitted', 'submission-rejected', 'terminal'
      )`
const RELEASE_5A_PAIRING_CHECK = `(lifecycle_state IN ('prepared', 'capability-requested')
        AND capability_artifact_id IS NULL)`
const FINAL_LIFECYCLE_CHECK = `lifecycle_state IN (
        'prepared', 'order-requested', 'order-request-rejected',
        'capability-requested', 'capability-bound',
        'order-submitted', 'submission-rejected', 'terminal'
      )`
const FINAL_PAIRING_CHECK = `(lifecycle_state IN (
        'prepared', 'order-requested', 'order-request-rejected', 'capability-requested'
      )
        AND capability_artifact_id IS NULL)`

function finalStatement(prefix: string): string {
  const matches = FINAL_PROFILE_SCHEMA_SQL.filter((statement) => statement.startsWith(prefix))
  if (matches.length !== 1) throw new Error(`profile schema statement is not unique: ${prefix}`)
  return matches[0]!
}

function finalRangePreparationsTableSql(): string {
  return finalStatement(`CREATE TABLE ${RANGE_PREPARATIONS_TABLE} (`)
}

/** The version 16 journal table: the final table with the version 16 CHECKs. */
function release5aRangePreparationsTableSql(): string {
  const finalSql = finalRangePreparationsTableSql()
  if (!finalSql.includes(FINAL_LIFECYCLE_CHECK) || !finalSql.includes(FINAL_PAIRING_CHECK)) {
    throw new Error('profile schema journal CHECKs changed')
  }
  return finalSql
    .replace(FINAL_LIFECYCLE_CHECK, RELEASE_5A_LIFECYCLE_CHECK)
    .replace(FINAL_PAIRING_CHECK, RELEASE_5A_PAIRING_CHECK)
}

/** The version 16 to 20 outgoing transfer tables. */
function previousOutgoingTransfersTableSql(version: number): string {
  const finalSql = finalStatement(`CREATE TABLE ${OUTGOING_TRANSFERS_TABLE} (`)
  if (finalSql.split(REFUSED_STATE).length !== 4) {
    throw new Error('profile schema outgoing transfer CHECKs changed')
  }
  const v20 = finalSql
    .replace(
      `AND (delivery_state IN ('prepared', 'delivery-pending', 'recipient-acknowledged')
          OR (funding_sequence = 1 AND delivery_state IN ('recipient-rejected', 'bearer-spent', 'reclaim-prepared', 'reclaimed')))`,
      "AND delivery_state IN ('prepared', 'delivery-pending', 'recipient-acknowledged')",
    )
    .replaceAll(", 'recipient-rejected'", '')
  return version === 20 ? v20 : v20.replaceAll(REFUSED_STATE, '')
}

/** The complete version 16 to 21 schema. Its manifest digest proves the reconstruction. */
export function release5aProfileSchemaSql(version = 16): readonly string[] {
  const finalMarker = profileSchemaMarkerTableSql(FINAL_PROFILE_SCHEMA_VERSION)
  const finalTable = finalRangePreparationsTableSql()
  const finalOutgoingTable = finalStatement(`CREATE TABLE ${OUTGOING_TRANSFERS_TABLE} (`)
  const previous = FINAL_PROFILE_SCHEMA_SQL.filter(
    (sql) =>
      sql !== ROLL_SCHEMA &&
      sql !== ABORT_REASON_SCHEMA &&
      (version >= 20 || !MELT_FAILURE_ANSWER_SCHEMA.includes(sql)) &&
      (version >= 19 || !MELT_SCHEMA.includes(sql)) &&
      (version >= 18 || !ONCHAIN_SCHEMA.includes(sql)),
  )
  return previous.map((statement) => {
    if (statement === finalMarker) {
      return profileSchemaMarkerTableSql(version)
    }
    if (version === 16 && statement === finalTable) return release5aRangePreparationsTableSql()
    if (version < 21 && statement === finalOutgoingTable)
      return previousOutgoingTransfersTableSql(version)
    if (statement.startsWith('CREATE TABLE wallet_proof_import_roots ('))
      return statement.replace(", 'aborted'", '').replace(/    spent_count INTEGER.*\n/, '')
    if (statement.startsWith('CREATE TRIGGER wallet_proof_import_complete '))
      return statement
        .replace(
          "OLD.state <> 'active' OR NEW.state = 'active' OR (NEW.state = 'complete' AND",
          "OLD.state = 'complete' OR NEW.state <> 'complete' OR",
        )
        .replace(' <> NEW.page_count)', ' <> NEW.page_count')
    return statement
  })
}

const previousMarkers = (version: number): readonly ProfileSchemaMarker[] =>
  FINAL_PROFILE_SCHEMA_MARKERS.map((marker) =>
    marker.name === 'schema-identity'
      ? {
          ...marker,
          expectedRows: marker.expectedRows.map((row) => ({
            ...row,
            schemaVersion: version,
          })),
        }
      : marker,
  )

export function getRelease5aProfileSchemaManifest(version = 16): ProfileSchemaManifest {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec(`
      PRAGMA application_id = ${FINAL_PROFILE_APPLICATION_ID};
      PRAGMA user_version = ${version};
      ${release5aProfileSchemaSql(version).join(';\n')};
    `)
    const captured = captureProfileSchemaManifest(database, {
      applicationId: FINAL_PROFILE_APPLICATION_ID,
      userVersion: version,
      markers: previousMarkers(version),
    })
    const digest = createHash('sha256').update(JSON.stringify(captured)).digest('hex')
    const expected = {
      21: 'ac1c693f1254bc4c3257aef5d118756675ad78fd364469f63a4e7112e83a1ade',
      16: RELEASE_5A_PROFILE_SCHEMA_MANIFEST_DIGEST,
      17: '233feceb8902a49f393e9e80a51dd6656a06a2f5d3199a0d6b997e1e33184dbb',
      18: 'b5b2ffaf061f5e5c35da878235f28ed2832a8fa251dd4622929e68108bf19c6a',
      20: 'd00ac1a4d8c9c0b7d4af66b67d2800679be6f54b1c4bb9ce6914f815a0534659',
      19: '890c5925f3e01e5dcf66d27e81ccf29f3ebc47e9f4ec2cf397dd8c31e93dd094',
    }[version]
    if (digest !== expected) {
      throw new Error(`release 5a profile schema reconstruction changed: ${digest}`)
    }
    return captured
  } finally {
    database.close()
  }
}

export async function assertUpgradeableProfile(
  directory: string,
  error: unknown,
  forUpgradeLock = false,
): Promise<void> {
  if (!(error instanceof ProfileSchemaRefusalError)) throw error
  if (error.reason !== 'sqlite-schema-mismatch') {
    // A partial checkpoint can leave mixed pages in the immutable main file.
    if (!forUpgradeLock || error.reason !== 'sqlite-corrupt') throw error
    const wal = await lstat(join(directory, `${DAEMON_PROFILE_DATABASE}-wal`)).catch(
      () => undefined,
    )
    if (!wal?.isFile()) throw error
  }
  for (const version of [16, 17, 18, 19, 20, 21, FINAL_PROFILE_SCHEMA_VERSION]) {
    try {
      return await withValidatedDaemonProfileReadSnapshot(
        directory,
        version === FINAL_PROFILE_SCHEMA_VERSION
          ? getFinalProfileSchemaManifest()
          : getRelease5aProfileSchemaManifest(version),
        () => undefined,
      )
    } catch (failure) {
      if (
        !(failure instanceof ProfileSchemaRefusalError) ||
        failure.reason !== 'sqlite-schema-mismatch'
      ) {
        throw failure
      }
      error = failure
    }
  }
  throw error
}

function readUserVersion(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA user_version').get() as
    | { user_version?: unknown }
    | undefined
  const version = row?.user_version
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) {
    throw new ProfileSchemaRefusalError('sqlite-corrupt')
  }
  return version
}

function checkpoint(database: DatabaseSync) {
  const result = database.prepare('PRAGMA wal_checkpoint(FULL)').get()
  if (result?.busy !== 0 || result.log !== result.checkpointed)
    throw new Error('daemon profile upgrade checkpoint did not complete')
}

/** Upgrade versions 16 through 21 or finish a committed upgrade under the daemon run lock. */
export function upgradeOpenProfileDatabase(database: DatabaseSync): 'current' | 'upgraded' {
  const version = readUserVersion(database)
  if (version < 16 || version > 21) {
    validateOpenProfileDatabase(database, getFinalProfileSchemaManifest())
    checkpoint(database)
    return 'current'
  }
  // A table rebuild must not rewrite or check the references of other tables.
  database.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON')
  try {
    database.exec('BEGIN IMMEDIATE')
    try {
      if (readUserVersion(database) !== version) {
        throw new ProfileSchemaRefusalError('sqlite-schema-mismatch')
      }
      validateOpenProfileDatabase(database, getRelease5aProfileSchemaManifest(version))
      rebuildProfileSchemaMarker(database)
      if (version === 16) rebuildTable(database, RANGE_PREPARATIONS_TABLE)
      rebuildTable(database, 'wallet_proof_import_roots')
      database.exec(ROLL_SCHEMA)
      if (version < 21) rebuildTable(database, OUTGOING_TRANSFERS_TABLE)
      if (version < 18) for (const sql of ONCHAIN_SCHEMA) database.exec(sql)
      if (version < 19) for (const sql of MELT_SCHEMA) database.exec(sql)
      if (version < 20) for (const sql of MELT_FAILURE_ANSWER_SCHEMA) database.exec(sql)
      database.exec(ABORT_REASON_SCHEMA)
      // Versions 16 to 19 stored the NUT-02 seconds for proof imports only.
      if (version < 20)
        database.exec(`UPDATE custody_operations SET keyset_expiry_ms = keyset_expiry_ms * 1000
        WHERE semantic_kind = 'generic-receive' AND wallet_stage = 'receive'
          AND request_path = '/internal/custody/completed-proof-import'
          AND retained_operation_key GLOB 'completed-proof-import:*'
          AND keyset_expiry_ms IS NOT NULL`)
      database.exec(`PRAGMA user_version = ${FINAL_PROFILE_SCHEMA_VERSION}`)
      validateOpenProfileDatabase(database, getFinalProfileSchemaManifest())
      database.exec('COMMIT')
    } catch (error) {
      try {
        database.exec('ROLLBACK')
      } catch {
        // A failed BEGIN leaves no transaction.
      }
      throw error
    }
    checkpoint(database)
    return 'upgraded'
  } finally {
    database.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON')
  }
}

function rebuildProfileSchemaMarker(database: DatabaseSync): void {
  for (const trigger of MARKER_TRIGGERS) database.exec(`DROP TRIGGER ${trigger}`)
  database.exec('ALTER TABLE profile_schema_marker RENAME TO profile_schema_marker_v16')
  database.exec(profileSchemaMarkerTableSql(FINAL_PROFILE_SCHEMA_VERSION))
  database.exec(
    `INSERT INTO profile_schema_marker (singleton, schema_name, schema_version, initialized_at_ms)
     SELECT singleton, schema_name, ${FINAL_PROFILE_SCHEMA_VERSION}, initialized_at_ms
     FROM profile_schema_marker_v16`,
  )
  database.exec('DROP TABLE profile_schema_marker_v16')
  for (const trigger of MARKER_TRIGGERS) database.exec(finalStatement(`CREATE TRIGGER ${trigger}`))
}

/** Rebuild one table with its final CHECKs. Each stored row keeps its values. */
function rebuildTable(database: DatabaseSync, table: string): void {
  const columns = (
    database.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string
    }>
  ).map(({ name }) => name)
  // The legacy rename keeps the references of other tables, and of the table
  // itself, on the original name, which the new table takes again.
  database.exec(`ALTER TABLE ${table} RENAME TO ${table}_previous`)
  database.exec(finalStatement(`CREATE TABLE ${table} (`))
  const list = columns.join(', ')
  const copied = database
    .prepare(`INSERT INTO ${table} (${list}) SELECT ${list} FROM ${table}_previous`)
    .run()
  const count = database.prepare(`SELECT count(*) AS count FROM ${table}_previous`).get() as {
    count: number
  }
  if (copied.changes !== count.count) throw new Error('profile table upgrade lost a row')
  // Dropping the old table drops its indexes, so the final indexes can take their names.
  database.exec(`DROP TABLE ${table}_previous`)
  const index = new RegExp(`^CREATE (UNIQUE )?INDEX \\w+\\s+ON ${table}\\s*\\(`)
  for (const sql of FINAL_PROFILE_SCHEMA_SQL)
    if (
      index.test(sql) ||
      (sql.startsWith('CREATE TRIGGER ') && sql.includes(' ON ' + table + ' '))
    )
      database.exec(sql)
}

/**
 * Upgrades the profile database of `directory` when it holds version 16 to 21. A
 * missing database is left to the validator. The caller holds the run lock.
 */
export async function upgradeDaemonProfileSchema(
  directory: string,
): Promise<'current' | 'upgraded'> {
  const path = join(directory, DAEMON_PROFILE_DATABASE)
  try {
    await access(path)
  } catch {
    return 'current'
  }
  const database = new DatabaseSync(path, { allowExtension: false })
  try {
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY')
    return upgradeOpenProfileDatabase(database)
  } finally {
    database.close()
  }
}
