import type { DatabaseSync } from 'node:sqlite'
import type { Roll, RollLink, RollAdapter } from '@bitcaster-market/client-sdk/numericRoll'
import type { DaemonStateSqliteSession } from './stateSqlite.ts'

function rows(db: DatabaseSync): Roll[] {
  const rows = db.prepare('SELECT * FROM daemon_numeric_rolls ORDER BY rowid DESC').all()
  return rows.map((record) => {
    const orders = JSON.parse(String(record.orders))
    const valid = ({ operationId, kind }: RollLink) =>
      typeof operationId === 'string' && (kind === 'sale' || kind === 'purchase')
    if (!Array.isArray(orders) || !orders.every(valid)) throw new Error('Invalid roll links')
    return { ...record, orders } as Roll
  })
}

// The preparation and this write share BEGIN IMMEDIATE. A stale decision rolls both back.
export function updateRoll(
  db: DatabaseSync,
  row: Roll,
  stopReason: Roll['stopReason'],
  link?: RollLink,
) {
  const orders = link ? [...row.orders, link] : row.orders
  const statement = db.prepare(`UPDATE daemon_numeric_rolls
    SET orders=$updated,stopReason=$reason,revision=revision+1
    WHERE rollId=$rollId AND revision=$revision AND orders=$orders AND shares=$shares
    AND targetConditionId=$targetConditionId AND createdAtMs=$createdAtMs
    AND stopReason IS $stopReason AND stopReason IS NOT 'market' AND stopReason IS NOT 'done'
    AND rowid=(SELECT max(rowid) FROM daemon_numeric_rolls
      WHERE mint=$mint AND sourceConditionId=$sourceConditionId AND side=$side)`)
  const updated = JSON.stringify(orders)
  const original = { ...row, orders: JSON.stringify(row.orders) }
  const result = statement.run({ ...original, updated, reason: stopReason })
  if (result.changes !== 1) throw new Error('Roll changed')
  return { ...row, orders, stopReason, revision: row.revision + 1 }
}

export function rollStore(
  storage: DaemonStateSqliteSession,
): Pick<RollAdapter, 'rows' | 'start' | 'stop'> {
  return {
    rows: () => storage.read(rows),
    start: (row, previous) =>
      storage.transaction((db) => {
        const { mint, sourceConditionId, side } = row
        const latest = rows(db).find(
          (r) => r.mint === mint && r.sourceConditionId === sourceConditionId && r.side === side,
        )
        if (latest && (latest.rollId !== previous?.rollId || latest.revision !== previous.revision))
          return { current: latest }
        if (row.revision) {
          if (!latest || latest.rollId !== row.rollId) throw new Error('Missing roll')
          return updateRoll(db, latest, null)
        }
        db.prepare(
          `INSERT INTO daemon_numeric_rolls VALUES ($rollId,$mint,$sourceConditionId,
          $side,$targetConditionId,$shares,$orders,$stopReason,$createdAtMs,$revision)`,
        ).run({ ...row, orders: '[]', stopReason: null, revision: 1 })
        return { ...row, revision: 1 }
      }),
    stop: (row, reason) => storage.transaction((db) => updateRoll(db, row, reason)),
  }
}
