import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DAEMON_PROFILE_DATABASE } from '../../src/profileSchema.ts'
import { release5aProfileSchemaSql } from '../../src/profileSchemaUpgrade.ts'

/**
 * Give an initialized test profile the marker, the empty journal and the outgoing transfer
 * table of an older release. The outgoing transfers keep their rows.
 */
export function predecessorProfile(directory: string, version: number) {
  const db = new DatabaseSync(join(directory, DAEMON_PROFILE_DATABASE))
  try {
    const sql = release5aProfileSchemaSql(version).filter((s) =>
      /^(CREATE TABLE (profile_schema_marker|daemon_ctf_range_preparations|daemon_outgoing_cashu_transfers) |CREATE TRIGGER profile_schema_marker_)|ON (daemon_ctf_range_preparations|daemon_outgoing_cashu_transfers) /.test(
        s,
      ),
    )
    const tables = sql.filter((s) => s.startsWith('CREATE TABLE '))
    // The legacy rename keeps the references of other tables on the original name.
    db.exec(`PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;
      ${version < 20 ? 'ALTER TABLE custody_operations DROP COLUMN melt_failure_answer;' : ''}
      ${version < 19 ? 'ALTER TABLE custody_operations DROP COLUMN melt_outpoint;' : ''}
      ${version < 19 ? 'ALTER TABLE custody_operations DROP COLUMN melt_pending_seen;' : ''}
      ${version < 18 ? 'DROP TABLE daemon_onchain_mint_quotes; DROP TABLE daemon_nut20_counters;' : ''}
      DROP TABLE daemon_numeric_rolls;
      DROP TABLE profile_schema_marker;
      DROP TABLE daemon_ctf_range_preparations;
      ALTER TABLE daemon_outgoing_cashu_transfers RENAME TO outgoing_previous;
      ${tables.join(';')};
      INSERT INTO daemon_outgoing_cashu_transfers SELECT * FROM outgoing_previous;
      DROP TABLE outgoing_previous;
      ${sql.filter((s) => !tables.includes(s)).join(';')};
      INSERT INTO profile_schema_marker VALUES (1,'bitcaster-daemon-profile',${version},0);
      PRAGMA user_version = ${version}`)
  } finally {
    db.close()
  }
}
