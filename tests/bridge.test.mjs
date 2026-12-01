import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const script = await readFile(new URL('../src/bridge.js', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('the panel binds one chat and refreshes through the host without sending an ID', async () => {
  const events = new Map(), sent = [], reports = [];
  const documentElement = { dataset: {} };
  let poll;
  const parent = { postMessage: message => sent.push(message) };
  const window = {
    parent,
    addEventListener: (type, handler) => events.set(type, handler),
    renderContextReport: report => reports.push(report),
  };
  const host = (message, source = parent) => events.get('message')({
    source, data: { jsonrpc: '2.0', ...message },
  });
  vm.runInNewContext(script, {
    window, document: { documentElement, hidden: false, readyState: 'complete', addEventListener() {} },
    setTimeout, clearTimeout,
    setInterval: callback => { poll = callback; return 1; },
    clearInterval: () => { poll = null; },
  });
  const first = sent.shift();
  assert.equal(first.method, 'ui/initialize');
  host({id:first.id, result:{hostContext:{theme:'light'}}});
  await settle();
  assert.equal(documentElement.dataset.theme, 'light');
  host({method:'ui/notifications/host-context-changed', params:{theme:'dark'}});
  assert.equal(documentElement.dataset.theme, 'dark');
  host({method:'ui/notifications/host-context-changed', params:{theme:'light'}});
  assert.equal(documentElement.dataset.theme, 'light');
  assert.equal(sent.shift().method, 'ui/notifications/initialized');
  const initial = {method:'ui/notifications/tool-result', params:{structuredContent:{status:'ok',threadId:'main'}}};
  host(initial, {});
  assert.equal(reports.length,0);
  host(initial);
  assert.equal(reports.at(-1).threadId,'main');
  const read = events.get('context-refresh')();
  assert.equal(sent.length,1);
  assert.equal(sent[0].method,'tools/call');
  assert.equal(sent[0].params.name,'get_context_report');
  assert.equal(Object.keys(sent[0].params.arguments).length,0);
  await poll();
  assert.equal(sent.length,1);
  host({id:sent.shift().id,result:{structuredContent:{status:'ok',threadId:'other'}}});
  await read;
  assert.equal(reports.at(-1).status,'unavailable');
  host({id:82,method:'ui/resource-teardown',params:{}});
  assert.equal(poll,null);
  assert.equal(sent.at(-1).id,82);
});
