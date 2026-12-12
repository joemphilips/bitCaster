import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DAEMON_PROFILE_DATABASE } from '../../src/profileSchema.ts'
import { release5aProfileSchemaSql } from '../../src/profileSchemaUpgrade.ts'

/** Give a freshly initialized test profile the marker and empty journal of an older release. */
export function predecessorProfile(directory: string, version: number) {
  const db = new DatabaseSync(join(directory, DAEMON_PROFILE_DATABASE))
  try {
    const sql = release5aProfileSchemaSql(version).filter((s) =>
      /^(CREATE TABLE (profile_schema_marker|daemon_ctf_range_preparations) |CREATE TRIGGER profile_schema_marker_)|ON daemon_ctf_range_preparations /.test(
        s,
      ),
    )
    db.exec(`PRAGMA foreign_keys = OFF;
      ALTER TABLE custody_operations DROP COLUMN melt_outpoint;
      ALTER TABLE custody_operations DROP COLUMN melt_pending_seen;
      ${version < 18 ? 'DROP TABLE daemon_onchain_mint_quotes; DROP TABLE daemon_nut20_counters;' : ''}
      DROP TABLE profile_schema_marker;
      DROP TABLE daemon_ctf_range_preparations;
      ${sql.join(';')};
      INSERT INTO profile_schema_marker VALUES (1,'bitcaster-daemon-profile',${version},0);
      PRAGMA user_version = ${version}`)
  } finally {
    db.close()
  }
}
