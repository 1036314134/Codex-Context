import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { parseArgs } from 'node:util';
import { getReport } from '../src/report.mjs';
import { createQuotaState, noteQuota, summarizeQuota } from '../src/quota.mjs';

const { values } = parseArgs({ options: {
  thread: { type: 'string' },
  port: { type: 'string', default: '0' },
  demo: { type: 'boolean' },
} });
const thread = values.thread || process.env.CODEX_THREAD_ID;
if (!thread && !values.demo) {
  console.error('请通过 --thread <会话 UUID> 指定本机会话，或使用 --demo 查看示例。');
  process.exit(1);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');

function demoReport(now) {
  const threadId = '00000000-0000-4000-8000-000000000001';
  const at = new Date(now).toISOString();
  const reset = Math.floor((now + 3 * 86_400_000) / 1000);
  const quota = createQuotaState();
  noteQuota(quota, 'session_meta', {
    id: threadId, model_provider: 'openai', creator_account_id: 'example', account_scoped: true,
  }, at, threadId);
  noteQuota(quota, 'turn_context', { turn_id: 'demo-turn' }, at, threadId);
  const trend = [14500, 26700, 31100, 44900, 51800, 61440].map((input, index) => ({
    at: new Date(now - (5 - index) * 8 * 60_000).toISOString(), input,
  }));
  const percentages = [62, 63, 63, 64, 65, 66];
  const outputs = [800, 1100, 900, 1400, 1800, 1940];
  let totalTokens = 0;
  trend.forEach((point, index) => {
    totalTokens += point.input + outputs[index];
    noteQuota(quota, 'event_msg', {
      type: 'token_count',
      rate_limits: { limit_id: 'codex', plan_type: 'plus',
        secondary: { window_minutes: 10080, used_percent: percentages[index], resets_at: reset } },
      info: { total_token_usage: { total_tokens: totalTokens } },
    }, point.at, threadId);
  });
  return {
    status: 'ok', threadId,
    model: 'demo-model', effort: 'high', window: 128000,
    latest: { input: 61440, cachedInput: 49152, output: 1940, reasoning: 680, total: 63380 },
    cumulative: { input: 230440, cachedInput: 143152, output: 7940, reasoning: 2680, total: 238380 },
    updatedAt: at, compactedAt: null, compactions: 0,
    trend, quota: summarizeQuota(quota, now),
    routing: [], turns: [{ id: 'demo-turn', at, model: 'demo-model', effort: 'high' }],
    proxy: {
      status: 'matched', inspected: 6, matched: 1, different: 1,
      records: [{ at, requested: 'demo-model', recorded: 'demo-model-2026-11' }],
    },
  };
}
const demoStartedAt = Date.now();
const readReport = () => values.demo ? demoReport(demoStartedAt) : getReport(thread);
// A launcher can retain the same local tab across a preview restart.
const previewKey = process.env.CODEX_CONTEXT_PREVIEW_KEY || randomBytes(16).toString('hex');
if (!/^[a-f0-9]{32}$/.test(previewKey)) throw new Error('Invalid preview key');
const route = '/' + previewKey + '/';
const label = values.demo ? '示例数据' : '本地实时预览';

// The preview is bound to a single chat at startup. No browser input selects local files.
const previewClient = `
  let pending = false;
  async function refreshPreview() {
    if (pending || document.hidden) return;
    pending = true;
    try {
      const response = await fetch('./report', {cache: 'no-store'});
      if (!response.ok) throw new Error();
      window.renderContextReport(await response.json());
    } catch {
      window.renderContextReport({status: 'unavailable'});
    } finally {
      pending = false;
    }
  }
  window.addEventListener('context-refresh', refreshPreview);
  document.addEventListener('visibilitychange', refreshPreview);
  setInterval(refreshPreview, 5000);
`;

const server = http.createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  if (request.method !== 'GET' || request.headers.host !== '127.0.0.1:' + server.address().port ||
      ![route, route + 'report'].includes(request.url)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const report = await readReport();
    if (request.url === route + 'report') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(report));
      return;
    }
    const template = await readFile(new URL('../src/panel.html', import.meta.url), 'utf8');
    const data = JSON.stringify({ report, label }).replaceAll('<', '\\u003c');
    const html = template.replace('</head>', () => '<script>window.__CODEX_CONTEXT_PREVIEW__=' + data + '</script></head>')
      .replace('<!--CODEX_CONTEXT_BRIDGE-->', () => '<script>' + previewClient + '</script>');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  } catch {
    response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }).end('暂时无法读取面板数据。');
  }
});
server.on('error', (error) => {
  console.error('预览启动失败', error.code);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log('http://127.0.0.1:' + server.address().port + route);
});
