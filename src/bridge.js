// MCP Apps transport for the embedded panel. The host attaches the thread ID.
(() => {
  if (window.parent === window || window.__CODEX_CONTEXT_PREVIEW__) return;

  let nextId = 0;
  let connected = false;
  let connecting = false;
  let closed = false;
  let reading = false;
  let interval;
  let boundThreadId;
  const pending = new Map();
  const send = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const render = (report) => window.renderContextReport?.(report);
  function setTheme(context) {
    if (context?.theme === 'light' || context?.theme === 'dark') {
      document.documentElement.dataset.theme = context.theme;
    }
  }

  function request(method, params) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Host request timed out'));
      }, 12000);
      pending.set(id, { resolve, reject, timeout });
      send({ id, method, params });
    });
  }

  function showResult(result) {
    if (closed) return;
    const report = result?.structuredContent;
    if (result?.isError || !report?.status ||
        (boundThreadId && report.threadId && report.threadId !== boundThreadId)) {
      render({ status: 'unavailable' });
      return;
    }
    // A thread entrypoint has one instance per chat, including during a refresh.
    if (report.threadId) boundThreadId = report.threadId;
    render(report);
  }

  async function refresh() {
    if (!connected || reading || document.hidden) return;
    reading = true;
    try {
      showResult(await request('tools/call', { name: 'get_context_report', arguments: {} }));
    } catch {
      render({ status: 'unavailable' });
    } finally {
      reading = false;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (message.method === 'ui/notifications/tool-result') {
      showResult(message.params);
    } else if (message.method === 'ui/notifications/host-context-changed') {
      setTheme(message.params);
    } else if (message.method === 'ui/resource-teardown') {
      closed = true;
      connected = false;
      clearInterval(interval);
      send({ id: message.id, result: {} });
    } else if (!message.method && pending.has(message.id)) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(call.timeout);
      if (message.error) call.reject(new Error('Host rejected request'));
      else call.resolve(message.result);
    }
  });

  async function connect() {
    if (connecting || connected || closed) return;
    connecting = true;
    try {
      const host = await request('ui/initialize', {
        appInfo: { name: 'codex-context', version: '0.2.1' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      });
      if (closed) return;
      setTheme(host?.hostContext);
      connected = true;
      send({ method: 'ui/notifications/initialized' });
      interval = setInterval(refresh, 5000);
    } catch {
      render({ status: 'unavailable' });
    } finally {
      connecting = false;
    }
  }
  window.addEventListener('context-refresh', () => connected ? refresh() : connect());
  document.addEventListener('visibilitychange', refresh);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', connect, { once: true });
  } else {
    void connect();
  }
})();
