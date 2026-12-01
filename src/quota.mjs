const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
const subscriptionPlans = new Set([
  'free', 'go', 'plus', 'pro', 'prolite', 'pro_lite', 'team', 'business', 'enterprise', 'edu',
]);

function blankForecast(method) {
  return { method, status: 'insufficient', at: null, ratePerDay: null, startedAt: null };
}

export function emptyQuota() {
  return {
    status: 'unavailable', staleReason: null, bucket: null, usedPercent: null, remainingPercent: null,
    observedAt: null, resetAt: null, periodStartAt: null, elapsedPercent: null, samples: 0, history: [],
    conversation: { estimatedPercent: null, accountDeltaPercent: null, startedAt: null,
      observedTurns: 0, precisionPercent: null },
    forecast: blankForecast('period_average'), recentForecast: blankForecast('observation_average'),
  };
}

export function createQuotaState() {
  return { provider: null, account: null, subscriptionSession: false, turn: null, responses: 0,
    recentIds: new Set(), waitingForOwnResponse: false, epoch: null };
}

const round = n => Math.round(n * 10000) / 10000;
const stamp = ms => new Date(ms).toISOString();

function weeklyWindow(limits) {
  const pool = limits.limit_id ?? 'codex';
  if (pool !== 'codex') return null;
  for (const slot of ['primary', 'secondary']) {
    const w = limits[slot];
    if (w?.window_minutes !== 10080 || !Number.isFinite(w.used_percent)
        || w.used_percent < 0 || w.used_percent > 100 || !Number.isSafeInteger(w.resets_at)
        || w.resets_at <= 0 || w.resets_at > 253402300799) continue;
    return { slot, used: w.used_percent, reset: w.resets_at * 1000, plan: limits.plan_type ?? null };
  }
  return null;
}

function startEpoch(sample, periodBaselineValid) {
  return {
    first: sample, last: null, samples: 0, sum: 0, countedTurns: 0, lastCountedTurn: null,
    granularity: 1, history: [], recent: [], lastTotal: null, activityAt: null, activityTurn: null,
    periodBaselineValid,
  };
}

function applySample(state, sample, total) {
  let e = state.epoch;
  if (e && sample.at < e.last.at) return;
  const sameWindow = e && Math.abs(sample.reset - e.first.reset) <= 2 * minute;
  if (!e || !sameWindow || sample.plan !== e.first.plan || sample.used < e.last.used) {
    // A lower counter with an unchanged reset date can reflect an allowance
    // adjustment. The inferred start of the seven-day window no longer serves
    // as a known zero baseline for this pacing segment.
    state.epoch = e = startEpoch(sample, !sameWindow);
  }
  const previous = e.last;
  if (previous && sample.at === previous.at && sample.used === previous.used) return;
  const newUsage = previous && (sample.responses > previous.responses
    || (!sample.responses && Number.isSafeInteger(total) && Number.isSafeInteger(e.lastTotal) && total > e.lastTotal));
  if (state.subscriptionSession && subscriptionPlans.has(sample.plan) && newUsage && sample.turn
      && sample.turn === previous.turn && sample.turn === e.activityTurn && sample.at > previous.at
      && sample.at - e.activityAt <= 10 * minute) {
    e.sum += sample.used - previous.used;
    if (e.lastCountedTurn !== sample.turn) {
      e.countedTurns++;
      e.lastCountedTurn = sample.turn;
    }
  }
  if (!previous || previous.turn !== sample.turn || newUsage) {
    e.activityAt = sample.at;
    e.activityTurn = sample.turn;
  }
  if (Number.isSafeInteger(total) && total >= 0) e.lastTotal = total;
  if (!Number.isInteger(sample.used)) {
    const digits = Math.abs(Math.round(sample.used * 10) - sample.used * 10) < 1e-7 ? 0.1 : 0.01;
    e.granularity = Math.min(e.granularity, digits);
  }
  const point = { at: sample.at, used: sample.used };
  if (!previous || previous.used !== sample.used) {
    e.history.push(point);
    if (e.history.length > 47) e.history.splice(1, 1);
  }
  // Keep at most one baseline per 5-minute block for the six-hour recent pace.
  if (!e.recent.length || Math.floor(e.recent.at(-1).at / (5 * minute)) !== Math.floor(sample.at / (5 * minute))) {
    e.recent.push(point);
  }
  while (e.recent.length && e.recent[0].at < sample.at - 6 * hour) e.recent.shift();
  e.last = sample;
  e.samples++;
}

// Consume the selected thread only. The account identity and response IDs stay
// local and are never serialized into the report.
export function noteQuota(state, type, data, at, threadId) {
  if (type === 'session_meta') {
    if (data.id && data.id !== threadId) return;
    const account = typeof data.creator_account_id === 'string' ? data.creator_account_id : null;
    const provider = typeof data.model_provider === 'string' ? data.model_provider : null;
    if (account !== state.account || provider !== state.provider) Object.assign(state, createQuotaState());
    state.provider = provider;
    state.account = account;
    state.subscriptionSession = provider === 'openai' && !!account && data.account_scoped === true;
    state.waitingForOwnResponse = Boolean(data.forked_from_id || data.forked_from_thread_id
      || data.source?.subagent || (data.session_id && data.id && data.session_id !== data.id));
    return;
  }
  if (type === 'turn_context') {
    if (typeof data.turn_id === 'string') state.turn = data.turn_id;
    return;
  }
  if (type === 'token_usage_record') {
    if (data.thread_id !== threadId || typeof data.response_id !== 'string'
        || !data.response_id.length || data.response_id.length > 192) return;
    state.waitingForOwnResponse = false;
    if (!state.recentIds.has(data.response_id)) {
      state.recentIds.add(data.response_id);
      state.responses++;
      if (state.recentIds.size > 64) state.recentIds.delete(state.recentIds.values().next().value);
    }
    return;
  }
  if (type !== 'event_msg') return;
  if (['task_started', 'turn_started'].includes(data.type)) {
    state.turn = typeof data.turn_id === 'string' ? data.turn_id : null;
    return;
  }
  if (['task_complete', 'turn_complete', 'turn_aborted'].includes(data.type)) {
    state.turn = null;
    return;
  }
  if (data.type !== 'token_count' || !at || state.waitingForOwnResponse || !data.rate_limits
      || (state.provider && state.provider !== 'openai')) return;
  const limits = data.rate_limits;
  if (limits.limit_id != null && limits.limit_id !== 'codex') return;
  const w = weeklyWindow(limits);
  if (!w) {
    state.epoch = null;
    return;
  }
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms < w.reset - week - 2 * minute || ms >= w.reset) return;
  // An info:null event repeating a cached percentage supplies no fresh usage
  // evidence. Retain changes and first readings, which can also arrive alone.
  const last = state.epoch?.last;
  if (data.info == null && last && w.reset === last.reset
      && w.plan === last.plan && w.used === last.used && state.responses === last.responses) return;
  applySample(state, { ...w, at: ms, turn: state.turn, responses: state.responses },
    data.info?.total_token_usage?.total_tokens);
}

function forecast(method, baseline, latest, reset, minSpan, now) {
  const f = blankForecast(method);
  f.startedAt = stamp(baseline.at);
  if (latest.used === 100) return { ...f, status: 'exhausted', at: stamp(latest.at) };
  const span = latest.at - baseline.at;
  const delta = latest.used - baseline.used;
  if (span < minSpan || delta < 2) return f;
  const perDay = delta * day / span;
  const eta = latest.at + (100 - latest.used) * day / perDay;
  if (eta < now) return { ...f, ratePerDay: round(perDay) };
  return { ...f, ratePerDay: round(perDay), status: eta < reset ? 'before_reset' : 'after_reset',
    at: eta < reset ? stamp(eta) : null };
}

export function summarizeQuota(state, now = Date.now()) {
  const result = emptyQuota();
  const e = state?.epoch;
  if (!e?.last) return result;
  const first = e.first;
  const last = e.last;
  const reset = last.reset;
  const start = reset - week;
  const staleReason = now >= reset ? 'reset' : now - last.at > 6 * hour ? 'old_snapshot' : null;
  Object.assign(result, {
    status: staleReason ? 'stale' : 'ok', staleReason, bucket: 'codex', usedPercent: last.used,
    remainingPercent: round(100 - last.used), observedAt: stamp(last.at), resetAt: stamp(reset),
    periodStartAt: stamp(start), elapsedPercent: round(Math.max(0, (last.at - start) * 100 / week)),
    samples: e.samples, history: e.history.map(p => ({ at: stamp(p.at), usedPercent: p.used })),
    conversation: { estimatedPercent: e.countedTurns ? round(e.sum) : null,
      accountDeltaPercent: round(last.used - first.used), startedAt: stamp(first.at),
      observedTurns: e.countedTurns, precisionPercent: e.granularity },
  });
  if (last.at !== e.history.at(-1).at) result.history.push({ at: stamp(last.at), usedPercent: last.used });
  if (!staleReason) {
    if (e.periodBaselineValid || last.used === 100) {
      result.forecast = forecast('period_average', { at: start, used: 0 }, last, reset, 6 * hour, now);
    }
    result.recentForecast = forecast('observation_average', e.recent[0] ?? last, last, reset, 30 * minute, now);
  }
  return result;
}
