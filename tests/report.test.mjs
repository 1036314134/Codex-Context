import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { getReport } from '../src/report.mjs';

const id = '12345678-1234-1234-1234-123456789abc';
const other = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const at = '2026-12-01T01:00:00.000Z';
const later = '2026-12-01T01:01:00.000Z';
const sensitive = 'private text that must never reach a report';
const row = (type, payload, timestamp = at) => JSON.stringify({ timestamp, type, payload }) + '\n';
const event = (payload, timestamp) => row('event_msg', payload, timestamp);
const counts = (input, output) => ({
  input_tokens: input, cached_input_tokens: 1, output_tokens: output,
  reasoning_output_tokens: 2, total_tokens: input + output,
});

async function fixture(t, content = '', archived = false) {
  const testsDir = path.dirname(fileURLToPath(import.meta.url));
  const codexHome = await mkdtemp(path.join(testsDir, '.report-fixture-'));
  t.after(() => rm(codexHome, { force: true, recursive: true }));
  const directory = path.join(codexHome, ...(archived ? ['archived_sessions'] : ['sessions', '2026', '12', '01']));
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'rollout-2026-12-01T01-00-00-' + id + '.jsonl');
  await writeFile(file, content);
  return { codexHome, file, read: () => getReport(id, { codexHome }) };
}

test('isolates the exact thread, extracts only metadata and separates cumulative from latest input', async t => {
  const latest = counts(3012, 26);
  const cumulative = counts(40000, 128);
  const { read } = await fixture(t, [
    row('session_meta', { id, base_instructions: sensitive }),
    event({ type: 'task_started', turn_id: 'turn1', model_context_window: 50000 }),
    row('turn_context', { model: 'model-a', effort: 'high', policy: sensitive }),
    row('response_item', { type: 'message', content: sensitive }),
    row('token_usage_record', { thread_id: id, usage: latest, thread_token_usage: cumulative }),
    event({ type: 'token_count', info: {
      last_token_usage: latest, total_token_usage: cumulative, model_context_window: 100000,
    } }),
    event({ type: 'token_count', info: null }),
    row('token_usage_record', { thread_id: other, usage: counts(12, 1) }),
    event({ type: 'item_completed', item: { type: 'AgentMessage', content: sensitive } }),
    row('turn_context', { turn_id: 'turn2', model: 'model-b', reasoning_effort: 'low' }, later),
  ].join(''));
  const result = await read();
  assert.equal(result.status, 'ok');
  assert.equal(result.threadId, id);
  assert.equal(result.model, 'model-b');
  assert.equal(result.effort, 'low');
  assert.equal(result.window, 100000);
  assert.deepEqual(result.latest, { input: 3012, cachedInput: 1, output: 26, reasoning: 2, total: 3038 });
  assert.equal(result.cumulative.input, 40000);
  assert.deepEqual(result.trend, [{ at, input: 3012 }]);
  assert.deepEqual(result.turns.map(x => x.id), ['turn1', 'turn2']);
  assert.deepEqual(result.routing, []);
  assert.equal(result.updatedAt, later);
  assert.ok(!JSON.stringify(result).includes(sensitive));
});

test('merges compaction markers and accepts explicit routing evidence only', async t => {
  const { read } = await fixture(t, [
    row('turn_context', { turn_id: 't', model: 'a' }),
    row('compacted', { message: sensitive }),
    event({ type: 'item_completed', turn_id: 't', item: { type: 'ContextCompaction' } }),
    event({ type: 'context_compacted', turn_id: 't' }),
    row('compacted', { message: sensitive }, later),
    event({ type: 'model_reroute', from_model: 'a', to_model: 'b', reason: 'highRiskCyberActivity' }, later),
    event({ type: 'model_reroute', from_model: sensitive, to_model: 'c' }, later),
  ].join(''));
  const result = await read();
  assert.equal(result.compactions, 2);
  assert.equal(result.compactedAt, later);
  assert.deepEqual(result.routing, [{ at: later, from: 'a', to: 'b', reason: 'highRiskCyberActivity' }]);
});

test('compaction busy check follows the current turn across completion and interruption', async t => {
  const { read, file } = await fixture(t, event({ type: 'task_started', turn_id: 'a' }));
  assert.equal((await read()).turnActive, true);
  await appendFile(file, event({ type: 'task_complete', turn_id: 'old' }));
  assert.equal((await read()).turnActive, true);
  await appendFile(file, event({ type: 'task_complete', turn_id: 'a' }));
  assert.equal((await read()).turnActive, false);
  await appendFile(file, event({ type: 'task_started', turn_id: 'b' }) + event({ type: 'turn_aborted', turn_id: 'b' }));
  assert.equal((await read()).turnActive, false);
});

test('rescans a truncated log and waits for a complete appended line', async t => {
  const { read, file } = await fixture(t, row('turn_context', { turn_id: 'one', model: 'old' }));
  assert.equal((await read()).model, 'old');
  const next = row('turn_context', { turn_id: 'two', model: 'new' }, later);
  await appendFile(file, 'invalid\n' + next.slice(0, -5));
  assert.equal((await read()).model, 'old');
  await appendFile(file, next.slice(-5));
  const results = await Promise.all([read(), read(), read()]);
  for (const r of results) {
    assert.equal(r.model, 'new');
    assert.equal(r.turns.length, 2);
  }
  await writeFile(file, row('turn_context', { model: 'replaced' }));
  assert.equal((await read()).turns.length, 1);
  assert.equal((await read()).model, 'replaced');
});

test('locates archived sessions, including a move while monitoring', async t => {
  const { read, file, codexHome } = await fixture(t, row('turn_context', { model: 'archived' }));
  assert.equal((await read()).model, 'archived');
  const archive = path.join(codexHome, 'archived_sessions');
  await mkdir(archive);
  await rename(file, path.join(archive, path.basename(file)));
  assert.equal((await read()).model, 'archived');
  assert.equal((await getReport(other, { codexHome })).status, 'not_found');
  assert.equal((await getReport('../secrets', { codexHome })).status, 'not_found');
  assert.equal((await getReport(null, { codexHome })).status, 'unbound');
});

test('discards mismatched session metadata and safely skips oversized lines across refreshes', async t => {
  const { read, file } = await fixture(t);
  await appendFile(file, 'x'.repeat(5 * 1024 * 1024));
  assert.equal((await read()).turns.length, 0);
  await appendFile(file, '\n' + row('turn_context', { model: 'after-big-line' }));
  assert.equal((await read()).model, 'after-big-line');
  await appendFile(file, row('session_meta', { id: other }));
  assert.equal((await read()).status, 'unavailable');
  assert.equal((await read()).model, null);
});

const sqlite = await import('node:sqlite').catch(() => null);
const request = (response_id, timestamp = at, thread_id = id) => row('token_usage_record', {
  response_id, thread_id, usage: counts(100, 25), thread_token_usage: counts(1000, 250),
}, timestamp);

test('matches exact proxy keys, excludes imported, wrong app/provider, ambiguous and foreign rows', { skip: !sqlite }, async t => {
  const { codexHome } = await fixture(t, [
    request('resp_raw'), request('resp_oldstyle'), request('resp_scoped', later), request('resp_scoped', later),
    request('resp_ambiguous'), request('resp_imported'), request('resp_wrongapp'), request('resp_wrongprovider'),
    request('resp_foreign', at, other), request('unknown response with spaces'),
  ].join(''));
  const proxyDb = path.join(codexHome, 'proxy.db');
  const db = new sqlite.DatabaseSync(proxyDb);
  db.exec(`CREATE TABLE proxy_request_logs (request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT,
    data_source TEXT, request_model TEXT, model TEXT);
    CREATE INDEX idx_request_logs_provider ON proxy_request_logs(provider_id, app_type)`);
  const insert = db.prepare('INSERT INTO proxy_request_logs VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('resp_raw', 'codex', 'p1', 'proxy', 'A', 'A');
  insert.run('session:resp_oldstyle', 'codex', 'p1', 'proxy', 'A', 'B');
  insert.run('session:codex:p-deleted:resp_scoped', 'codex', 'p-deleted', 'proxy', 'A', 'B');
  insert.run('resp_ambiguous', 'codex', 'p1', 'proxy', 'A', 'B');
  insert.run('session:codex:p2:resp_ambiguous', 'codex', 'p2', 'proxy', 'A', 'C');
  insert.run('resp_imported', 'codex', 'p1', 'codex_session', 'A', 'B');
  insert.run('resp_wrongapp', 'claude', 'p1', 'proxy', 'A', 'B');
  insert.run('session:codex:p2:resp_wrongprovider', 'codex', 'p1', 'proxy', 'A', 'B');
  insert.run('resp_foreign', 'codex', 'p1', 'proxy', 'A', 'X');
  db.close();
  const before = await readFile(proxyDb);
  const files = await readdir(codexHome);
  const r = await getReport(id, { codexHome, proxyDb });
  assert.deepEqual(r.proxy, {
    status: 'matched', inspected: 7, matched: 3, different: 2, records: [
      { at: later, requested: 'A', recorded: 'B' },
      { at, requested: 'A', recorded: 'B' },
      { at, requested: 'A', recorded: 'A' },
    ],
  });
  assert.deepEqual(await readFile(proxyDb), before);
  assert.deepEqual(await readdir(codexHome), files);
  assert.ok(!JSON.stringify(r).includes('resp_'));
  assert.deepEqual(r.routing, []);
  assert.equal((await getReport(id, { codexHome })).proxy.status, 'unavailable');
});

test('unmatched, missing, locked and invalid databases preserve rollout metrics; IDs limited to latest 30', { skip: !sqlite }, async t => {
  const { codexHome } = await fixture(t, Array.from({ length: 33 }, (_, i) => request('resp_number_' + i)).join(''));
  const proxyDb = path.join(codexHome, 'proxy.db');
  assert.equal((await getReport(id, { codexHome, proxyDb })).proxy.status, 'unavailable');
  const db = new sqlite.DatabaseSync(proxyDb);
  try {
    const bad = await getReport(id, { codexHome, proxyDb });
    assert.equal(bad.proxy.status, 'unavailable');
    assert.equal(bad.latest.input, 100);
    db.exec('CREATE TABLE proxy_request_logs (request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT, data_source TEXT, request_model TEXT, model TEXT)');
    db.prepare("INSERT INTO proxy_request_logs VALUES (?, 'codex', 'p', 'proxy', 'a', 'b')").run('resp_number_0');
    const r = await getReport(id, { codexHome, proxyDb });
    assert.deepEqual(r.proxy, { status: 'no_match', inspected: 30, matched: 0, different: 0, records: [] });
    db.exec('BEGIN EXCLUSIVE');
    const locked = await getReport(id, { codexHome, proxyDb });
    assert.equal(locked.status, 'ok');
    assert.equal(locked.proxy.status, 'unavailable');
  } finally {
    db.close();
  }
});

test('reads live WAL rows, and leaves a checkpointed WAL directory unchanged', { skip: !sqlite }, async t => {
  const { codexHome } = await fixture(t, request('resp_wal'));
  const proxyDb = path.join(codexHome, 'wal-test.db');
  const db = new sqlite.DatabaseSync(proxyDb);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE proxy_request_logs (request_id TEXT PRIMARY KEY, app_type TEXT, provider_id TEXT,
      data_source TEXT, request_model TEXT, model TEXT);
    INSERT INTO proxy_request_logs VALUES ('resp_wal', 'codex', 'p', 'proxy', 'a', 'a')`);
  try {
    assert.equal((await getReport(id, { codexHome, proxyDb })).proxy.matched, 1);
  } finally {
    db.close();
  }
  const files = await readdir(codexHome);
  const r = await getReport(id, { codexHome, proxyDb });
  assert.equal(r.proxy.status, 'unavailable');
  assert.deepEqual(await readdir(codexHome), files);
});
