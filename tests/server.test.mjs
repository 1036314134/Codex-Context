import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const testsDir = dirname(fileURLToPath(import.meta.url));
const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const uri = 'ui://codex-context/context-panel.html';
const thread = '12345678-1234-1234-1234-123456789abc';
const otherThread = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const call = (id, name, meta = {}, args = {}) => rpc(id, 'tools/call', { name, _meta: meta, arguments: args });

async function createHome(t) {
  const home = await mkdtemp(join(testsDir, '.server-fixture-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function run(home, messages) {
  const input = messages.map(message => JSON.stringify(message)).join('\n') + '\n';
  const result = spawnSync(process.execPath, [server], {
    input, encoding: 'utf8', cwd: home, timeout: 8000,
    // A shared server must ignore this process-wide conversation hint.
    env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: thread },
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  for (const reply of replies) assert.equal(reply.jsonrpc, '2.0');
  return new Map(replies.map(reply => [reply.id, reply]));
}

test('stdio publishes a thread entrypoint and an embedded UI resource with its refresh bridge', async t => {
  const home = await createHome(t);
  const replies = run(home, [
    rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    rpc(2, 'tools/list'), rpc(3, 'resources/list'), rpc(4, 'resources/read', { uri }),
    rpc(5, 'resources/read', { uri: 'file:///unregistered' }),
  ]);
  assert.equal(replies.size, 5);
  assert.equal(replies.get(1).result.protocolVersion, '2025-11-25');
  const [panel, refresh, compact] = replies.get(2).result.tools;
  assert.equal(panel.name, 'open_context_panel');
  assert.deepEqual(panel._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
  assert.equal(panel._meta.ui.resourceUri, uri);
  assert.ok(refresh._meta.ui.visibility.includes('app'));
  assert.equal(compact.name, 'compact_context');
  assert.deepEqual(compact._meta.ui.visibility, ['app']);
  assert.equal(compact.annotations.readOnlyHint, false);
  assert.equal(replies.get(3).result.resources[0].uri, uri);
  const [resource] = replies.get(4).result.contents;
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.text, /ui\/initialize/);
  assert.match(resource.text, /get_context_report/);
  assert.doesNotMatch(resource.text, /<!--CODEX_CONTEXT_BRIDGE-->/);
  assert.equal(replies.get(5).error.code, -32002);
});

test('report tools bind only to consistent per-call host metadata and return whitelisted report data', async t => {
  const home = await createHome(t);
  const day = join(home, 'sessions', '2026', '12', '01');
  await mkdir(day, { recursive: true });
  const rows = [
    { type: 'session_meta', payload: { id: thread } },
    { type: 'turn_context', payload: { model: 'model-a', effort: 'high' } },
    { type: 'response_item', payload: { type: 'message', content: 'SECRET-PROMPT' } },
  ];
  await writeFile(join(day, 'rollout-2026-12-01T10-00-00-' + thread + '.jsonl'),
    rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const replies = run(home, [
    call(1, 'open_context_panel'), call(2, 'get_context_report', { thread_id: thread }),
    call(3, 'open_context_panel', { 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) }),
    call(4, 'get_context_report', { 'openai/threadId': otherThread }),
    call(5, 'get_context_report', { 'openai/threadId': thread, threadId: otherThread }),
    call(6, 'get_context_report', {}, { threadId: thread }),
    call(7, 'get_context_report', { threadId: '../../unsafe' }),
  ]);
  const read = id => replies.get(id).result.structuredContent;
  assert.equal(read(1).status, 'unbound');
  assert.equal(read(1).threadId, null);
  assert.equal(read(2).status, 'ok');
  assert.equal(read(2).threadId, thread);
  assert.equal(read(2).model, 'model-a');
  assert.deepEqual(read(3), read(2));
  assert.equal(read(4).status, 'not_found');
  assert.equal(read(5).status, 'unbound');
  assert.equal(replies.get(6).error.code, -32602);
  assert.equal(read(7).status, 'unbound');
  for (const reply of replies.values()) {
    assert.doesNotMatch(JSON.stringify(reply), /SECRET-PROMPT|server-fixture/);
  }
});

test('compaction rejects invalid challenges, conflicting bindings and active turns before invoking the desktop', async t => {
  const home = await createHome(t);
  const day = join(home, 'sessions', '2026', '12', '01');
  await mkdir(day, { recursive: true });
  await writeFile(join(day, 'rollout-2026-12-01T10-00-00-' + thread + '.jsonl'),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'pending' } }) + '\n');
  const args = { nonce: '0123456789abcdef'.repeat(2) };
  const replies = run(home, [
    call(1, 'compact_context', { threadId: thread }, {}),
    call(2, 'compact_context', { threadId: thread }, { ...args, threadId: thread }),
    call(3, 'compact_context', { threadId: thread }, { nonce: '../file' }),
    call(4, 'compact_context', {}, args),
    call(5, 'compact_context', { thread_id: otherThread, threadId: thread }, args),
    call(6, 'compact_context', { threadId: thread }, args),
    call(7, 'compact_context', { threadId: thread }, args),
  ]);
  for (const id of [1, 2, 3]) assert.equal(replies.get(id).error.code, -32602);
  for (const id of [4, 5]) assert.equal(replies.get(id).result.structuredContent.status, 'unavailable');
  for (const id of [6, 7]) assert.equal(replies.get(id).result.structuredContent.status, process.platform === 'win32' ? 'busy' : 'unavailable');
});
