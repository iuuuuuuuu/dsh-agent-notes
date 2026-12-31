import { strict as assert } from 'node:assert';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');

// 经实际槽位挂载宿主页闸门，始终不打开看板。请求故意允许在取消后返回，
// 让迟到的响应和迟到的 JSON 都能检验客户端隔离，而不是由测试替它过滤。
function harness(hidden = false) {
  const document = new EventTarget();
  document.hidden = hidden;
  const requests = [];
  const timers = new Set();
  const tabs = [];
  const sandbox = {
    document, AbortController,
    fetch(url, { signal }) {
      const { promise, resolve, reject } = Promise.withResolvers();
      requests.push({ url, signal, resolve, reject, reply: available => resolve(Response.json({ available })) });
      return promise;
    },
    setTimeout(fn, ms) {
      const timer = { fn, ms };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); }
  };
  vm.runInNewContext(source, sandbox, { filename: 'src/client.js' });
  let gate, cleanup;
  const react = { useEffect(run) { cleanup = run(); } };
  const slots = {
    inject(name, install) { install(); },
    register({ name, id }, component) {
      if (name === 'conversation.input.left') gate = component;
      if (id === 'agent-notes-board') {
        tabs.push(true);
        return () => tabs.push(false);
      }
    }
  };
  sandbox.createAgentNotesClient(name => name === 'react' ? react : {}).apply({
    get: name => name === 'slots' ? slots : undefined, inject() {}
  });
  return {
    requests, timers, tabs,
    mount(sessionId = 'main', cwd = '/repo') { gate({ sessionId, cwd }); return cleanup; },
    listeners: () => getEventListeners(document, 'visibilitychange').length,
    hide(value) {
      document.hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    tick(ms) {
      assert.equal(timers.size, 1, '只能有一个请求期限或下一轮定时器');
      const [timer] = timers;
      assert.equal(timer.ms, ms);
      timers.delete(timer);
      timer.fn();
    }
  };
}

test('宿主页初始隐藏不探测；恢复即查，前台未打开看板仍能发现首篇', async () => {
  const h = harness(true);
  const dispose = h.mount();
  assert.equal(h.requests.length, 0);
  assert.equal(h.timers.size, 0);
  h.hide(false);
  h.hide(false);
  assert.equal(h.requests.length, 1);
  h.requests[0].reply(false);
  await flush();
  assert.deepEqual(h.tabs, []);
  h.tick(4000);
  h.requests[1].reply(true);
  await flush();
  assert.deepEqual(h.tabs, [true]);
  h.hide(true);
  assert.equal(h.timers.size, 0, '隐藏时不能留下下一轮唤醒');
  h.hide(false);
  assert.equal(h.requests.length, 3);
  dispose();
  assert.ok(h.requests[2].signal.aborted);
  assert.equal(h.timers.size, 0);
  assert.equal(h.listeners(), 0);
  h.hide(true);
  h.hide(false);
  assert.equal(h.requests.length, 3);
});

test('隐藏时打断尚未读完的正文，恢复后迟到的旧判定不能改 tab 或续约', async () => {
  const h = harness();
  const dispose = h.mount();
  const body = Promise.withResolvers();
  h.requests[0].resolve({ ok: true, json: () => body.promise });
  await flush();
  h.hide(true);
  assert.ok(h.requests[0].signal.aborted);
  assert.equal(h.timers.size, 0);
  h.hide(false);
  h.requests[1].reply(true);
  await flush();
  body.resolve({ available: false });
  await flush();
  assert.deepEqual(h.tabs, [true]);
  h.tick(4000);
  assert.equal(h.requests.length, 3);
  dispose();
});

test('首轮无响应也能超时重试；过期、错误或无效结果不撤销有效判定', async () => {
  const h = harness();
  const dispose = h.mount();
  h.tick(10000);
  assert.ok(h.requests[0].signal.aborted);
  assert.deepEqual(h.tabs, []);
  h.tick(4000);
  h.requests[1].reply(true);
  await flush();
  h.requests[0].reply(false);
  await flush();
  assert.deepEqual(h.tabs, [true]);
  h.tick(4000);
  h.tick(10000);
  assert.ok(h.requests[2].signal.aborted);
  h.requests[2].reject(h.requests[2].signal.reason);
  await flush();
  for (const fail of [
    req => req.reject(new Error('offline')),
    req => req.resolve(Response.json({ available: false }, { status: 503 })),
    req => req.resolve(new Response('not JSON')),
    req => req.reply(0)
  ]) {
    h.tick(4000);
    fail(h.requests.at(-1));
    await flush();
    assert.deepEqual(h.tabs, [true]);
  }
  h.tick(4000);
  h.requests.at(-1).reply(false);
  await flush();
  assert.deepEqual(h.tabs, [true, false]);
  dispose();
  assert.equal(h.timers.size, 0);
});

test('主会话切换立即释放旧请求和监听；迟到卸载不影响新订阅', async () => {
  const h = harness();
  const old = h.mount('old');
  const current = h.mount('current');
  assert.ok(h.requests[0].signal.aborted);
  assert.equal(h.listeners(), 1);
  old();
  assert.ok(!h.requests[1].signal.aborted);
  h.requests[1].reply(true);
  h.requests[0].reply(false);
  await flush();
  assert.deepEqual(h.tabs, [true]);
  h.tick(4000);
  assert.equal(h.requests[2].url, 'agent-notes/status?session=current&cwd=%2Frepo');
  const next = h.mount('current', '/other');
  assert.ok(h.requests[2].signal.aborted);
  assert.deepEqual(h.tabs, [true, false]);
  current();
  next();
  assert.ok(h.requests[3].signal.aborted);
  h.requests[3].reply(true);
  await flush();
  assert.deepEqual(h.tabs, [true, false]);
  assert.equal(h.listeners(), 0);
  assert.equal(h.timers.size, 0);
});
