import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuotaState, noteQuota, summarizeQuota } from '../src/quota.mjs';

const thread = 'example-thread';
const minute = 60_000;
const day = 24 * 60 * minute;
const base = Date.parse('2026-12-01T00:00:00Z');
const reset = base + 3 * day;
const format = ms => new Date(ms).toISOString();
const metadata = { id: thread, model_provider: 'openai', account_scoped: true, creator_account_id: 'private-account' };

function session(meta = metadata) {
  const state = createQuotaState();
  const put = (type, data, minutes = 0) => noteQuota(state, type, data, format(base + minute * minutes), thread);
  put('session_meta', meta);
  const start = (id, at = 0) => put('event_msg', { type: 'task_started', turn_id: id }, at);
  const snapshot = (at, used, total, opts = {}) => {
    const w = { window_minutes: opts.duration ?? 10080, resets_at: (opts.reset ?? reset) / 1000, used_percent: used };
    put('event_msg', { type: 'token_count', info: total == null ? null : { total_token_usage: { total_tokens: total } },
      rate_limits: { limit_id: opts.pool ?? 'codex', plan_type: opts.plan ?? 'prolite', [opts.slot ?? 'primary']: w } }, at);
  };
  const get = (at = 60) => summarizeQuota(state, base + minute * at);
  return { state, put, start, snapshot, get };
}

test('reports account movements separately and sums only eligible active response intervals', () => {
  const { put, start, snapshot, get } = session();
  start('a');
  snapshot(0, 84, 100);
  snapshot(2, 85, 200);
  snapshot(3, 86, null); // account-wide change, no evidence of a response from this thread
  snapshot(5, 86, 300);
  put('event_msg', { type: 'task_complete' }, 6);
  snapshot(19, 87, null);
  start('b', 20);
  snapshot(21, 88, 400);
  snapshot(23, 89, 500, { slot: 'secondary' }); // same billing bucket
  snapshot(39, 91, 600); // long idle interval
  const r = get(40);
  assert.equal(r.usedPercent, 91);
  assert.equal(r.remainingPercent, 9);
  assert.equal(r.conversation.accountDeltaPercent, 7);
  assert.equal(r.conversation.estimatedPercent, 2);
  assert.equal(r.conversation.observedTurns, 2);
  assert.equal(r.conversation.precisionPercent, 1);
  assert.equal(r.history[0].usedPercent, 84);
  assert.equal(r.history.at(-1).usedPercent, 91);
  assert.ok(!JSON.stringify(r).includes('private-account'));
});

test('threshold movement without own responses or after a long gap cannot be attributed', () => {
  const { start, snapshot, get, put } = session();
  start('a');
  put('token_usage_record', { response_id: 'r1', thread_id: thread });
  snapshot(0, 40, 100);
  snapshot(9, 40, 100);
  snapshot(18, 40, 100);
  snapshot(20, 41, 100);
  put('token_usage_record', { response_id: 'r2', thread_id: thread }, 21);
  snapshot(21, 42, 200);
  assert.equal(get(21).conversation.estimatedPercent, null);
  put('token_usage_record', { response_id: 'r3', thread_id: thread }, 23);
  snapshot(23, 42, 300);
  assert.equal(get(23).conversation.estimatedPercent, 0);
  snapshot(24, 43, 400); // total changed without a new owned response id
  assert.equal(get(24).conversation.estimatedPercent, 0);
});

test('subscription, identity, pool and same-period requirements prevent mixed attribution', () => {
  const { start, snapshot, get, put } = session();
  start('a');
  snapshot(0, 40, 100);
  snapshot(1, 70, 120, { pool: 'codex-spark' });
  snapshot(2, 42, 200, { reset: reset + 1000 });
  assert.equal(get(3).conversation.estimatedPercent, 2);
  snapshot(4, 5, 300, { plan: 'plus' });
  assert.equal(get(4).conversation.estimatedPercent, null);
  assert.equal(get(4).forecast.status, 'insufficient');
  put('session_meta', { ...metadata, creator_account_id: 'different' }, 5);
  snapshot(5, 6, 400);
  assert.equal(get(5).history.length, 1);
  snapshot(6, 7, 500, { duration: 300 });
  assert.equal(get(6).status, 'unavailable');
  for (const meta of [{ ...metadata, account_scoped: false }, { ...metadata, model_provider: 'other' }]) {
    const c = session(meta);
    c.start('a'); c.snapshot(0, 10, 1); c.snapshot(1, 11, 2);
    assert.equal(c.get(2).conversation.estimatedPercent, null);
    if (meta.model_provider === 'other') assert.equal(c.get(2).status, 'unavailable');
  }
});

test('excludes inherited fork history until an owned response, and coalesces cached quota-only repeats', () => {
  const { put, start, snapshot, get } = session({ ...metadata, forked_from_id: 'parent' });
  start('inherited');
  snapshot(0, 1, 10);
  put('token_usage_record', { thread_id: 'parent', response_id: 'parent-response' });
  snapshot(2, 30, 25);
  assert.equal(get(3).status, 'unavailable');
  start('own');
  put('token_usage_record', { thread_id: thread, response_id: 'own1' });
  snapshot(5, 33, null);
  snapshot(6, 33, null);
  assert.equal(get(6).samples, 1);
  put('token_usage_record', { thread_id: thread, response_id: 'own2' });
  snapshot(7, 34, null);
  assert.equal(get(7).conversation.estimatedPercent, 1);
  assert.equal(get(7).conversation.accountDeltaPercent, 1);
});

test('predicts account exhaustion from independent period and observed speeds with the reset as cutoff', () => {
  const { start, snapshot, get } = session();
  start('a');
  snapshot(0, 80, 10);
  snapshot(40, 82, 20);
  const r = get(40);
  assert.equal(r.forecast.status, 'before_reset');
  assert.equal(r.forecast.method, 'period_average');
  assert.equal(r.forecast.startedAt, format(reset - 7 * day));
  assert.equal(r.recentForecast.status, 'before_reset');
  assert.equal(r.recentForecast.ratePerDay, 72);
  assert.equal(r.recentForecast.startedAt, format(base));
  assert.equal(r.recentForecast.at, format(base + 400 * minute));
  assert.equal(r.conversation.estimatedPercent, null);
  const slow = session();
  slow.snapshot(0, 2, 100);
  assert.equal(slow.get(0).forecast.status, 'after_reset');
  assert.equal(slow.get(0).forecast.at, null);
  assert.equal(slow.get(0).recentForecast.status, 'insufficient');
  const stale = get(40 + 361);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.staleReason, 'old_snapshot');
  assert.equal(stale.forecast.at, null);
  assert.equal(get(3 * 24 * 60).staleReason, 'reset');
});

test('resets estimator at downward corrections; sparse, invalid and exhausted signals are explicit', () => {
  const { start, snapshot, get } = session();
  start('a');
  snapshot(0, 55, 1); snapshot(2, 56, 2); snapshot(3, 8.5, 3);
  const resetReading = get(3);
  assert.equal(resetReading.forecast.status, 'insufficient');
  assert.equal(resetReading.conversation.estimatedPercent, null);
  assert.equal(resetReading.conversation.precisionPercent, 0.1);
  snapshot(4, 100, 4);
  assert.equal(get(4).forecast.status, 'exhausted');
  const empty = session();
  empty.snapshot(0, -1, 1);
  assert.equal(empty.get(0).status, 'unavailable');
});
