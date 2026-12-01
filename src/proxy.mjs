import { open, stat } from 'node:fs/promises';

const modelName = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/;
const providerLimit = 128;

export function emptyProxy(status = 'no_ids', inspected = 0) {
  return { status, inspected, matched: 0, different: 0, records: [] };
}

function providerIds(db) {
  // Seek from one provider to the next using CC Switch's provider index, even
  // when an old log belongs to a provider removed from the settings table.
  const indexed = db.prepare("SELECT name FROM pragma_index_info('idx_request_logs_provider') WHERE seqno=0")
    .get()?.name === 'provider_id';
  if (indexed) {
    return db.prepare(`WITH RECURSIVE ids(id) AS (
      SELECT MIN(provider_id) FROM proxy_request_logs
      UNION ALL
      SELECT (SELECT MIN(provider_id) FROM proxy_request_logs WHERE provider_id > ids.id)
      FROM ids WHERE ids.id IS NOT NULL LIMIT ?
    ) SELECT id FROM ids WHERE id IS NOT NULL`).all(providerLimit + 1).map(row => row.id);
  }
  // Small older installations can lack the secondary index. Avoid scanning a
  // large unindexed database during a panel refresh.
  if (db.prepare('SELECT 1 FROM proxy_request_logs LIMIT 1 OFFSET 4096').get()) return null;
  return db.prepare("SELECT DISTINCT provider_id AS id FROM proxy_request_logs WHERE app_type='codex' LIMIT ?")
    .all(providerLimit + 1).map(row => row.id);
}

function matchRecords(db, requests) {
  const columns = db.prepare("SELECT name, pk FROM pragma_table_info('proxy_request_logs')").all();
  const names = new Set(columns.map(x => x.name));
  const required = ['provider_id', 'app_type', 'data_source', 'request_model', 'model'];
  if (!columns.some(c => c.name === 'request_id' && c.pk === 1)
      || required.some(name => !names.has(name))) return emptyProxy('unavailable', requests.length);
  const providers = providerIds(db);
  if (!providers || providers.length > providerLimit) return emptyProxy('unavailable', requests.length);

  const candidates = new Map();
  for (const { id } of requests) {
    candidates.set(id, { id });
    candidates.set('session:' + id, { id });
    for (const provider of providers) {
      candidates.set('session:codex:' + provider + ':' + id, { id, provider });
    }
  }
  const keys = [...candidates.keys()];
  const matches = new Map();
  for (let i = 0; i < keys.length; i += 200) {
    const batch = keys.slice(i, i + 200);
    const placeholders = batch.map(() => '?').join(',');
    const rows = db.prepare(`SELECT request_id, provider_id, request_model, model
      FROM proxy_request_logs WHERE app_type='codex' AND data_source='proxy'
      AND request_id IN (${placeholders})`).all(...batch);
    for (const row of rows) {
      const key = candidates.get(row.request_id);
      if (!key || (key.provider !== undefined && key.provider !== row.provider_id)) continue;
      // Two proxy rows sharing an upstream ID cannot be attributed uniquely.
      matches.set(key.id, matches.has(key.id) ? null : row);
    }
  }
  const result = emptyProxy('no_match', requests.length);
  for (const { id, at } of requests.toReversed()) {
    const row = matches.get(id);
    if (!row) continue;
    const requested = typeof row.request_model === 'string' && modelName.test(row.request_model) ? row.request_model : null;
    const recorded = typeof row.model === 'string' && modelName.test(row.model) ? row.model : null;
    result.records.push({ at, requested, recorded });
    if (requested && recorded && requested !== recorded) result.different++;
  }
  result.matched = result.records.length;
  if (result.matched) result.status = 'matched';
  return result;
}

export async function readProxy(dbFile, requests) {
  if (!requests.length) return emptyProxy();
  const unavailable = emptyProxy('unavailable', requests.length);
  if (!dbFile) return unavailable;
  let db;
  try {
    const before = await stat(dbFile);
    if (!before.isFile()) return unavailable;
    const file = await open(dbFile, 'r');
    const header = Buffer.alloc(20);
    try {
      await file.read(header, 0, header.length, 0);
    } finally {
      await file.close();
    }
    if (header[18] === 2 || header[19] === 2) {
      // Even a read-only SQLite connection normally creates the WAL/SHM pair
      // when a checkpointed WAL database has no sidecars. Only read a live
      // WAL with its existing index; immutable mode could miss live changes.
      const [wal, shm] = await Promise.all([stat(dbFile + '-wal'), stat(dbFile + '-shm')]);
      if (!wal.isFile() || !shm.isFile()) return unavailable;
    }
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbFile, { readOnly: true, allowExtension: false, timeout: 0 });
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN;');
    return matchRecords(db, requests);
  } catch {
    return unavailable;
  } finally {
    if (db) db.close();
  }
}
