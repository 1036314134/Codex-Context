import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { emptyProxy, readProxy } from './proxy.mjs';
import { createQuotaState, emptyQuota, noteQuota, summarizeQuota } from './quota.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const metadataToken = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,159}$/;
const pageSize = 256 * 1024;
const maxLineBytes = 4 * 1024 * 1024;
const reports = new Map();
const pending = new Map();

function emptyReport(threadId, status) {
  return {
    status, threadId, model: null, effort: null, window: null, latest: null,
    cumulative: null, updatedAt: null, compactedAt: null, compactions: 0, turnActive: false,
    trend: [], routing: [], turns: [], proxy: emptyProxy(), quota: emptyQuota(),
  };
}

function token(value) {
  return typeof value === 'string' && metadataToken.test(value) ? value : null;
}

function iso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usage(value) {
  if (value == null || typeof value !== 'object') return null;
  const result = {
    input: count(value.input_tokens), cachedInput: count(value.cached_input_tokens),
    output: count(value.output_tokens), reasoning: count(value.reasoning_output_tokens),
    total: count(value.total_tokens),
  };
  return Object.values(result).every(v => v === null) ? null : result;
}

function appendRecent(array, value, limit) {
  array.push(value);
  if (array.length > limit) array.shift();
}

function recordUsage(report, latest, cumulative, at) {
  if (!latest && !cumulative) return;
  // One response can produce both a token_usage_record and a token_count event.
  const changed = !report.latest || latest?.input !== report.latest.input
    || latest?.total !== report.latest.total || cumulative?.total !== report.cumulative?.total;
  if (latest) report.latest = latest;
  if (cumulative) report.cumulative = cumulative;
  if (changed && latest?.input != null && at) {
    appendRecent(report.trend, { at, input: latest.input }, 120);
  }
}

function recordCompaction(state, kind, turnId, at) {
  // Some formats log both a compacted record and a lifecycle event for the
  // same operation. Count repeated operations in one turn for each format.
  if (!state.compaction || state.compaction.turnId !== turnId) {
    state.compaction = { turnId, compacted: 0, event: 0, item: 0 };
  }
  const counts = state.compaction;
  const previous = Math.max(counts.compacted, counts.event, counts.item);
  if (++counts[kind] > previous) {
    state.report.compactions++;
    state.report.compactedAt = at;
  }
}

function applyRecord(state, row) {
  const report = state.report;
  const data = row?.payload;
  if (!data || typeof data !== 'object') return;
  if (data.thread_id && data.thread_id !== report.threadId) return;
  const at = iso(row.timestamp);
  noteQuota(state.quota, row.type, data, at, report.threadId);
  if (row.type === 'session_meta') {
    if (data.id && data.id !== report.threadId) state.wrongThread = true;
  } else if (row.type === 'turn_context') {
    const id = token(data.turn_id) || state.startedTurn;
    state.startedTurn = id;
    report.model = token(data.model);
    report.effort = token(data.effort ?? data.reasoning_effort);
    const turn = { id, at, model: report.model, effort: report.effort };
    if (id && report.turns.at(-1)?.id === id) Object.assign(report.turns.at(-1), turn);
    else appendRecent(report.turns, turn, 30);
  } else if (row.type === 'compacted') {
    recordCompaction(state, 'compacted', token(data.turn_id) || state.startedTurn, at);
  } else if (row.type === 'event_msg' && data.type === 'context_compacted') {
    recordCompaction(state, 'event', token(data.turn_id) || state.startedTurn, at);
  } else if (row.type === 'event_msg' && data.type === 'item_completed'
      && ['ContextCompaction', 'contextCompaction', 'context_compaction'].includes(data.item?.type)) {
    recordCompaction(state, 'item', token(data.turn_id) || state.startedTurn, at);
  } else if (row.type === 'token_usage_record') {
    recordUsage(report, usage(data.usage), usage(data.thread_token_usage), at);
    const id = data.response_id;
    if (data.thread_id === report.threadId && typeof id === 'string'
        && /^[a-zA-Z0-9][a-zA-Z0-9._-]{5,191}$/.test(id)) {
      state.responseIds.delete(id);
      state.responseIds.set(id, { id, at });
      if (state.responseIds.size > 30) state.responseIds.delete(state.responseIds.keys().next().value);
    }
  } else if (row.type === 'event_msg' && data.type === 'token_count') {
    const info = data.info;
    if (!info) return;
    const window = count(info.model_context_window);
    if (window > 0) report.window = window;
    recordUsage(report, usage(info.last_token_usage), usage(info.total_token_usage), at);
  } else if (row.type === 'event_msg' && ['task_started', 'turn_started'].includes(data.type)) {
    state.startedTurn = token(data.turn_id);
    report.turnActive = true;
    const window = count(data.model_context_window);
    if (window > 0) report.window = window;
  } else if (row.type === 'event_msg' && ['task_complete', 'turn_complete', 'turn_aborted', 'turn_completed'].includes(data.type)) {
    if (!data.turn_id || !state.startedTurn || state.startedTurn === data.turn_id) report.turnActive = false;
  } else if (row.type === 'event_msg' && ['model_reroute', 'model_rerouted'].includes(data.type)) {
    // Some producers retain explicit notices. Ordinary model changes never imply rerouting.
    const from = token(data.from_model ?? data.fromModel);
    const to = token(data.to_model ?? data.toModel);
    if (from && to) appendRecent(report.routing, { from, to, reason: token(data.reason), at }, 30);
  } else {
    return;
  }
  if (at) report.updatedAt = at;
}

function parseLine(state, bytes) {
  let row;
  try {
    row = JSON.parse(bytes.toString('utf8'));
  } catch {
    return;
  }
  applyRecord(state, row);
}

// Read only appended bytes after the first scan. Commit the cursor only for a
// complete line; skip oversized lines without retaining prompts or tool output.
async function readAppend(handle, state, end) {
  const page = Buffer.allocUnsafe(pageSize);
  let position = state.offset;
  let parts = [];
  let pendingBytes = 0;
  while (position < end) {
    const { bytesRead } = await handle.read(page, 0, Math.min(end - position, page.length), position);
    if (!bytesRead) break;
    const chunk = page.subarray(0, bytesRead);
    let start = 0;
    while (start < bytesRead) {
      const newline = chunk.indexOf(10, start);
      const stop = newline === -1 ? bytesRead : newline;
      const part = chunk.subarray(start, stop);
      pendingBytes += part.length;
      if (pendingBytes > maxLineBytes) {
        state.skipping = true;
        parts = [];
      }
      if (!state.skipping) {
        if (newline !== -1 && !parts.length) parseLine(state, part);
        else {
          parts.push(Buffer.from(part));
          if (newline !== -1) parseLine(state, Buffer.concat(parts, pendingBytes));
        }
      }
      if (newline === -1) {
        if (state.skipping) state.offset = position + bytesRead;
        break;
      }
      state.offset = position + newline + 1;
      state.skipping = false;
      parts = [];
      pendingBytes = 0;
      start = newline + 1;
    }
    position += bytesRead;
  }
}

const absent = err => err?.code === 'ENOENT' || err?.code === 'ENOTDIR';

async function children(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (err) {
    if (absent(err)) return [];
    throw err;
  }
}

async function findRollout(directory, id, depth = 0) {
  const entries = await children(directory);
  const hit = entries.find(entry => entry.isFile() && entry.name.startsWith('rollout-')
    && entry.name.toLowerCase().endsWith('-' + id + '.jsonl'));
  if (hit) return path.join(directory, hit.name);
  // The normal layout is YYYY/MM/DD. Archived rollouts can also be flat.
  if (depth === 3) return null;
  const pattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
  const dirs = entries.filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  for (const name of dirs) {
    const found = await findRollout(path.join(directory, name), id, depth + 1);
    if (found) return found;
  }
  return null;
}

async function resolveFile(home, id, previous) {
  if (previous) {
    try {
      if ((await lstat(previous)).isFile()) return previous;
    } catch (err) {
      if (!absent(err)) throw err;
    }
  }
  for (const root of ['sessions', 'archived_sessions']) {
    const file = await findRollout(path.join(home, root), id);
    if (file) return file;
  }
  return null;
}

async function load(home, id, key) {
  let state = reports.get(key);
  const file = await resolveFile(home, id, state?.file);
  if (!file) {
    reports.delete(key);
    return emptyReport(id, 'not_found');
  }
  const canonicalHome = await realpath(home);
  const root = path.relative(home, file).split(path.sep)[0];
  const canonicalPath = await realpath(file);
  const relative = path.relative(path.join(canonicalHome, root), canonicalPath);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return emptyReport(id, 'unavailable');
  }
  const handle = await open(canonicalPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return emptyReport(id, 'unavailable');
    if (!state || state.file !== file || state.ino !== stat.ino || state.dev !== stat.dev
        || stat.size < state.size || (stat.size === state.size && stat.mtimeMs !== state.mtimeMs)) {
      state = { file, ino: stat.ino, dev: stat.dev, size: -1, offset: 0, responseIds: new Map(), quota: createQuotaState(),
        skipping: false, wrongThread: false, startedTurn: null, report: emptyReport(id, 'ok') };
    }
    if (stat.size !== state.size) await readAppend(handle, state, stat.size);
    state.size = stat.size;
    state.mtimeMs = stat.mtimeMs;
    reports.delete(key);
    reports.set(key, state);
    if (reports.size > 16) reports.delete(reports.keys().next().value);
    return state.wrongThread ? emptyReport(id, 'unavailable') : structuredClone(state.report);
  } finally {
    await handle.close();
  }
}

export async function getReport(threadId, options = {}) {
  if (!threadId) return emptyReport(null, 'unbound');
  if (typeof threadId !== 'string' || !uuid.test(threadId)) return emptyReport(null, 'not_found');
  const id = threadId.toLowerCase();
  const home = path.resolve(options.codexHome || process.env.CODEX_HOME || path.join(homedir(), '.codex'));
  const key = home + '\0' + id;
  if (!pending.has(key)) {
    const task = load(home, id, key).catch(() => {
      reports.delete(key);
      return emptyReport(id, 'unavailable');
    }).finally(() => pending.delete(key));
    pending.set(key, task);
  }
  const report = await pending.get(key);
  if (report.status !== 'ok') return report;
  const state = reports.get(key);
  const proxyDb = options.proxyDb === undefined && !options.codexHome
    ? path.join(homedir(), '.cc-switch', 'cc-switch.db') : options.proxyDb;
  return { ...report, quota: summarizeQuota(state?.quota),
    proxy: await readProxy(proxyDb, [...(state?.responseIds.values() || [])]) };
}
