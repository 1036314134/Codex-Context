import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { getReport } from './report.mjs';
import { compactContext } from './compact.mjs';

const versions = ['2025-11-25', '2025-06-18'];
const resourceUri = 'ui://codex-context/context-panel.html';
const mimeType = 'text/html;profile=mcp-app';
const resource = { uri: resourceUri, name: 'Codex Context', mimeType };
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const inputSchema = { type: 'object', properties: {}, additionalProperties: false };
const tools = [
  {
    name: 'open_context_panel',
    title: '打开上下文面板',
    description: 'Open context usage, model routing and weekly allowance estimates for the calling Codex chat.',
    inputSchema, annotations: readOnly,
    _meta: {
      ui: { resourceUri },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
      'openai/outputTemplate': resourceUri,
    },
  },
  {
    name: 'get_context_report',
    title: '读取上下文用量',
    description: 'Read token counts, compaction, model routing and weekly allowance estimates for the calling Codex chat.',
    inputSchema, annotations: readOnly,
    _meta: { ui: { visibility: ['app', 'model'] }, 'openai/widgetAccessible': true },
  },
  {
    name: 'compact_context',
    title: '压缩当前对话的上下文',
    description: 'Activate the native Compact command after confirmation in the calling chat panel.',
    inputSchema: {
      type: 'object', properties: { nonce: { type: 'string', pattern: '^[0-9a-f]{32}$' } },
      required: ['nonce'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] }, 'openai/widgetAccessible': true },
  },
];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function hostThreadId(meta) {
  if (!isObject(meta)) return null;
  let turn = meta['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try { turn = JSON.parse(turn); } catch { turn = null; }
  }
  const candidates = [
    meta['openai/threadId'], meta['openai/thread_id'], meta.codexThreadId, meta.codex_thread_id,
    meta.threadId, meta.thread_id, turn?.thread_id, meta.thread?.id,
  ].filter(value => value != null);
  if (!candidates.length || !candidates.every(value => typeof value === 'string' && uuid.test(value))) return null;
  const ids = new Set(candidates.map(value => value.toLowerCase()));
  return ids.size === 1 ? [...ids][0] : null;
}

async function readPanel() {
  const [template, bridge] = await Promise.all([
    readFile(new URL('./panel.html', import.meta.url), 'utf8'),
    readFile(new URL('./bridge.js', import.meta.url), 'utf8'),
  ]);
  const marker = '<!--CODEX_CONTEXT_BRIDGE-->';
  if (!template.includes(marker)) throw new Error('Missing panel bridge marker');
  return template.replace(marker, () => '<script>' + bridge + '</script>');
}

function summary(report) {
  if (report.status === 'unbound') return '宿主未提供当前对话标识。';
  if (report.status === 'not_found') return '未找到当前对话的本地会话记录。';
  if (report.status !== 'ok') return '当前对话的本地会话记录暂不可读。';
  const lines = ['当前对话'];
  if (report.model) lines.push('配置模型 ' + report.model);
  if (report.latest?.input != null) lines.push('最近一次输入 ' + report.latest.input + ' tokens');
  if (report.window != null) lines.push('上下文窗口 ' + report.window + ' tokens');
  if (report.compactions != null) lines.push('压缩 ' + report.compactions + ' 次');
  if (report.quota?.status === 'ok') {
    lines.push('账户周额度已用 ' + report.quota.usedPercent + '%');
    const share = report.quota.conversation?.estimatedPercent;
    if (Number.isFinite(share)) lines.push('对话活跃时段估算 ' + share + ' 个百分点');
  }
  return lines.join(' · ');
}

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// A duplicate host delivery should observe the first result, even if the first reply was lost.
const compactCalls = new Map();
let invokingDesktop = false;
async function callCompact(threadId, nonce) {
  if (!threadId || process.platform !== 'win32') return { status: 'unavailable' };
  const key = threadId + ':' + nonce;
  if (compactCalls.has(key)) return compactCalls.get(key);
  if (invokingDesktop) return { status: 'busy' };
  invokingDesktop = true;
  const action = (async () => {
    const report = await getReport(threadId, { proxyDb: null });
    if (report.status !== 'ok') return { status: 'unavailable' };
    if (report.turnActive) return { status: 'busy' };
    return compactContext(threadId, nonce);
  })().finally(() => { invokingDesktop = false; });
  compactCalls.set(key, action);
  if (compactCalls.size > 64) compactCalls.delete(compactCalls.keys().next().value);
  return action;
}

async function dispatch(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'codex-context', version: '0.3.0' },
      };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'resources/list': return { resources: [resource] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'resources/read': {
      if (params.uri !== resourceUri) throw new RpcError(-32002, 'Resource not found');
      const ui = { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } };
      return { contents: [{ uri: resourceUri, mimeType, text: await readPanel(), _meta: { ui } }] };
    }
    case 'tools/call': {
      if (!tools.some(tool => tool.name === params.name)) throw new RpcError(-32602, 'Unknown tool');
      const threadId = hostThreadId(params._meta);
      if (params.name === 'compact_context') {
        const args = params.arguments;
        if (!isObject(args) || Object.keys(args).length !== 1 || typeof args.nonce !== 'string'
            || !/^[a-f0-9]{32}$/.test(args.nonce)) throw new RpcError(-32602, 'Invalid confirmation token');
        const result = await callCompact(threadId, args.nonce);
        return { content: [{ type: 'text', text: result.status }], structuredContent: result };
      }
      if (params.arguments !== undefined && (!isObject(params.arguments) || Object.keys(params.arguments).length)) {
        throw new RpcError(-32602, 'This tool takes no arguments');
      }
      const report = await getReport(threadId);
      report.canRequestCompact = process.platform === 'win32' && report.status === 'ok';
      return { content: [{ type: 'text', text: summary(report) }], structuredContent: report };
    }
    default: throw new RpcError(-32601, 'Method not found');
  }
}

function send(response) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n');
}

async function receive(line) {
  let message;
  try { message = JSON.parse(line); } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    send({ id: null, error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  if (!Object.hasOwn(message, 'id')) return; // Notifications never receive a reply.
  const id = message.id;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
    send({ id: null, error: { code: -32600, message: 'Invalid request ID' } });
    return;
  }
  try {
    if (message.params !== undefined && !isObject(message.params)) throw new RpcError(-32602, 'Invalid params');
    send({ id, result: await dispatch(message.method, message.params ?? {}) });
  } catch (error) {
    const detail = error instanceof RpcError ? { code: error.code, message: error.message }
      : { code: -32603, message: 'Unable to read local context data' };
    send({ id, error: detail });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => { if (line.trim()) void receive(line); });
