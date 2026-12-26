const test = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const { NetworkClient } = require('../out/lib/network');

function mockFetch(t, handler) {
  const original = global.fetch;
  global.fetch = handler;
  t.after(() => {
    global.fetch = original;
  });
}

test('応答ヘッダーを待つ通信をタイムアウトし、signalとリスナーを片付ける', async (t) => {
  let signal;
  mockFetch(t, async (_, options) => {
    signal = options.signal;
    return new Promise(() => {});
  });
  const network = new NetworkClient({ timeoutMs: 5 });
  await assert.rejects(network.json('https://example.test'), { name: 'TimeoutError' });
  assert(signal.aborted);
  assert.equal(getEventListeners(network.controller.signal, 'abort').length, 0);
});

test('応答本文の読み取りにもタイムアウトを適用する', async (t) => {
  let signal;
  mockFetch(t, async (_, options) => {
    signal = options.signal;
    return { ok: true, text: () => new Promise(() => {}) };
  });
  const network = new NetworkClient({ timeoutMs: 5 });
  await assert.rejects(network.text('https://example.test'), { name: 'TimeoutError' });
  assert(signal.aborted);
});

test('複数の通信をまとめてキャンセルし、新しい通信も開始しない', async (t) => {
  const signals = [];
  mockFetch(t, async (_, options) => {
    signals.push(options.signal);
    return new Promise(() => {});
  });
  const network = new NetworkClient();
  const first = network.json('https://example.test/a');
  const second = network.text('https://example.test/b');
  const checks = [first, second].map((request) => assert.rejects(request, { name: 'AbortError' }));
  network.cancel();
  await Promise.all(checks);
  assert(signals.every((signal) => signal.aborted));
  await assert.rejects(network.json('https://example.test/c'), { name: 'AbortError' });
  assert.equal(signals.length, 2);
  assert.equal(getEventListeners(network.controller.signal, 'abort').length, 0);
});

test('正常終了とHTTPエラー後も中断リスナーを残さない', async (t) => {
  mockFetch(t, async () => ({ ok: true, json: async () => ({ value: 1 }) }));
  const network = new NetworkClient();
  assert.deepEqual(await network.json('https://example.test'), { value: 1 });
  assert.equal(getEventListeners(network.controller.signal, 'abort').length, 0);
  global.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(network.json('https://example.test'), /HTTP 503/);
  assert.equal(getEventListeners(network.controller.signal, 'abort').length, 0);
});

test('npm の一時障害を再試行し、ログにパッケージ名を含めない', async (t) => {
  const logs = [];
  const client = new NetworkClient({ log: (line) => logs.push(line) });
  let calls = 0;
  mockFetch(t, async () =>
    ++calls === 1 ? { ok: false, status: 503 } : { ok: true, json: async () => 42 }
  );
  assert.equal(await client.json('https://registry.npmjs.org/private-name'), 42);
  assert.equal(calls, 2);
  assert.match(logs[0], /503 .*retry/);
  assert.doesNotMatch(logs.join(' '), /private-name/);
});
test('npm の404は再試行しない', async (t) => {
  let calls = 0;
  mockFetch(t, async () => {
    calls++;
    return { ok: false, status: 404 };
  });
  await assert.rejects(new NetworkClient().json('https://registry.npmjs.org/missing'), /404/);
  assert.equal(calls, 1);
});

test('OSVのタイムアウト後にHTTPSで同じクエリを再送する', async (t) => {
  const { EventEmitter } = require('node:events');
  const { Readable } = require('node:stream');
  const url = 'https://api.osv.dev/v1/querybatch';
  const body = '{"queries":[]}';
  const logs = [];
  mockFetch(t, async () => new Promise(() => {}));
  const transport = t.mock.method(require('node:https'), 'request', (target, options, callback) => {
    assert.equal(target, url);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['content-type'], 'application/json');
    const req = new EventEmitter();
    req.end = (value) => {
      assert.equal(value, body);
      callback(Object.assign(Readable.from([Buffer.from('{"results":[]}')]), { statusCode: 200 }));
    };
    return req;
  });
  const client = new NetworkClient({ timeoutMs: 1500, log: (line) => logs.push(line) });
  const response = await client.json(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body
  });
  assert.equal(transport.mock.callCount(), 1);
  assert.deepEqual(response.results, []);
  assert.match(logs.join(' '), /#2 https OK/);
  assert.equal(getEventListeners(client.controller.signal, 'abort').length, 0);
});

test('HTTPSへの切り替え後も停止できる', async (t) => {
  const { EventEmitter } = require('node:events');
  mockFetch(t, async () => {
    throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
  });
  const client = new NetworkClient();
  let signal;
  t.mock.method(require('node:https'), 'request', (_, options) => {
    signal = options.signal;
    return Object.assign(new EventEmitter(), { end: () => client.cancel() });
  });
  await assert.rejects(client.json('https://registry.npmjs.org/example'), { name: 'AbortError' });
  assert(signal.aborted);
});
