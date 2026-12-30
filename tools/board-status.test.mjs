/** 真 HTTP + 插件入口验证：status 与 board 必须看同一个会话、同一组笔记根。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerBoardRoutes } from '../lib/board-route.js';
import { mountHarness } from './harness.mjs';

function writeNote(root) {
  const dir = join(root, 'implemented', 'bug-fix');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '2026-11-19-existing.md');
  writeFileSync(file, '# Agent Note: 已有笔记\n\nStatus: implemented\n\n## Problem\n旧项目只保留脚本。\n');
  return file;
}

async function listen(t, dir, config = {}) {
  const sessions = new Map([
    ['notes-session', { header: { cwd: join(dir, 'notes-project') } }],
    ['plain-session', { header: { cwd: join(dir, 'plain-project') } }]
  ]);
  for (const session of sessions.values()) mkdirSync(session.header.cwd, { recursive: true });
  const { registered } = mountHarness({
    stateFile: join(dir, 'state.json'), sessions, withWebServer: true,
    config: { ...config, injectPolicy: false }
  });
  assert.equal(registered.routes.length, 1, '必须走 apply 挂出的路由，不另造判据');
  const server = createServer(registered.routes[0].handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return async (path) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/agent-notes/${path}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (response.headers.get('content-type').includes('text/html')) return response.text();
    return response.json();
  };
}

test('status: 旧式 notes-scripts 项目显示；空目录不显示；会话 cwd 优先于客户端参数', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'an-live-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = await listen(t, dir);
  const notes = join(dir, 'notes-project', '.agents', 'notes');
  const empty = join(dir, 'plain-project', '.agents', 'notes');
  mkdirSync(join(dir, 'notes-project', '.agents', 'notes-scripts'), { recursive: true });
  mkdirSync(empty, { recursive: true });
  const file = writeNote(notes);

  assert.equal((await call('status?session=notes-session')).available, true);
  assert.equal((await call('status?session=plain-session')).available, false);
  assert.equal((await call('board?session=notes-session')).total, 1);
  assert.equal((await call('status?session=plain-session&cwd=' + encodeURIComponent(join(dir, 'notes-project')))).available,
    false, '不能用别的 cwd 覆盖已知会话');
  assert.equal((await call('status?session=not-loaded&cwd=' + encodeURIComponent(join(dir, 'notes-project')))).available,
    true, '本会话未加载时可以用客户端声明的绝对 cwd');
  assert.equal((await call('status?session=unknown')).available, false, '不能猜活跃会话或进程目录');
  assert.equal((await call('status?cwd=.')).available, false);
  rmSync(file);
  assert.equal((await call('status?session=notes-session')).available, false, '删除最后一篇后要重新判定');
  writeNote(notes);
  assert.equal((await call('status?session=notes-session')).available, true, '同会话写回首篇无需重启');
});

test('status: 配置覆盖的笔记根与 board 一致，不因默认目录空而隐藏', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'an-custom-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notesRoot = join(dir, 'custom-notes');
  const call = await listen(t, dir, { notesRoot });
  assert.equal((await call('status?session=notes-session')).available, false);
  writeNote(notesRoot);
  assert.equal((await call('status?session=notes-session')).available, true);
  assert.equal((await call('board?session=notes-session')).total, 1);
});

test('data: 首屏基线、条件应答、旧客户端及正文非展示段落变更', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-live-revision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = await listen(t, dir);
  const notes = join(dir, 'notes-project', '.agents', 'notes');
  const file = writeNote(notes);
  const change = text => writeFileSync(file, '# Agent Note: 同名\n\nStatus: implemented\n\n## Problem\n示例\n\n## Verification\n' + text);
  change('第一版');
  const ui = await call('ui?session=notes-session');
  const initial = ui.match(/window\.__agentNotesRevision = '([a-f0-9]{16})';/)[1];
  const inline = JSON.parse(ui.match(/window\.__INLINE_DATA__ = (.+);\n<\/script>/)[1]);
  assert.ok(inline[0].rawBody.includes('第一版'));
  assert.equal(inline[0].sourceRoot, notes);
  assert.equal(inline[0].currentWorktree, true);
  const url = 'data?session=notes-session';
  const older = await call(url);
  assert.equal(older.revision, initial);
  assert.equal(older.notes[0].rawBody.split('\n').length, 3);
  assert.deepEqual(await call(url + '&revision=' + initial), { revision: initial, unchanged: true });
  change('第二版');
  const update = await call(url + '&revision=' + initial);
  assert.notEqual(update.revision, initial, '全文在瘦身前计入指纹');
  assert.deepEqual(update.notes, older.notes, '只改展示字段以外的内容，证明不是裁剪后的字段造成指纹差异');
  rmSync(file);
  const empty = await call(url + '&revision=' + update.revision);
  assert.notEqual(empty.revision, update.revision);
  assert.deepEqual(empty.notes, []);
  assert.deepEqual(await call(url + '&revision=' + empty.revision), { revision: empty.revision, unchanged: true });
});

test('显式拒绝的会话不使用客户端本地 cwd，未加载会话仍可兜底', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-remote-board-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeNote(dir);
  const server = createServer();
  let fallbacks = 0;
  registerBoardRoutes({ inject(_, mount) { mount({ webServer: { register({ handler }) { server.on('request', handler); } } }); } }, {
    notesRootFor: id => id === 'remote' ? [] : undefined,
    notesRootsForCwd: () => { fallbacks++; return [dir]; }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/agent-notes/`;
  for (const endpoint of ['ui', 'data', 'board', 'note']) {
    const res = await fetch(base + endpoint + '?session=remote&cwd=' + encodeURIComponent(dir));
    assert.equal(res.status, 409);
    assert.match(await res.text(), /REMOTE_SESSION_CWD/);
  }
  assert.equal(fallbacks, 0);
  const local = await fetch(base + 'data?session=loading&cwd=' + encodeURIComponent(dir));
  assert.equal((await local.json()).notes.length, 1);
  assert.equal(fallbacks, 1);
});
