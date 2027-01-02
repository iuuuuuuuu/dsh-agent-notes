/** 真 HTTP + 插件入口验证：status 与 board 必须看同一个会话、同一组笔记根。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { registerBoardRoutes } from '../lib/board-route.js';
import { MARKDOWN_TABLE_PATCH_ID } from '../lib/board-markdown.js';
import { mountHarness } from './harness.mjs';

const NOTE_ID = 'implemented/bug-fix/2026-11-19-existing.md';

function writeNote(root) {
  const file = join(root, NOTE_ID);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '# Agent Note: 已有笔记\n\nStatus: implemented\n\n## Problem\n旧项目只保留脚本。\n');
  return file;
}

async function listen(t, dir, config = {}, workingDirectory) {
  const sessions = new Map([
    ['notes-session', { header: { cwd: join(dir, 'notes-project') } }],
    ['plain-session', { header: { cwd: join(dir, 'plain-project') } }]
  ]);
  for (const session of sessions.values()) mkdirSync(session.header.cwd, { recursive: true });
  const { registered } = mountHarness({
    stateFile: join(dir, 'state.json'), sessions, workingDirectory, withWebServer: true,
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
  return async (path, expectedStatus = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/agent-notes/${path}`);
    assert.equal(response.status, expectedStatus);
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

test('status: 会话已加载但工作树已删除，拒绝使用客户端可读的旧目录', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-moved-worktree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = await listen(t, dir);
  const old = join(dir, 'notes-project');
  writeNote(join(old, '.agents', 'notes'));
  const query = '?session=plain-session&cwd=' + encodeURIComponent(old);
  assert.equal((await call('status?session=notes-session')).available, true);
  assert.equal((await call('board' + query)).total, 0);
  rmSync(join(dir, 'plain-project'), { recursive: true });
  assert.equal((await call('status' + query)).available, false);
  const ui = await call('ui' + query, 409);
  assert.match(ui, /NO_NOTES_ROOT/);
  assert.match(ui, /切换到有效的本地项目/);
  assert.ok(!ui.includes(old));
  for (const endpoint of ['data', 'board', 'note']) {
    assert.equal((await call(endpoint + query, 409)).reason, 'NO_NOTES_ROOT');
  }
});

for (const custom of [false, true]) {
  test(`失效的子目录不借用${custom ? '显式配置根' : '父仓库'}：已加载、未加载和仅带 cwd 的请求一致`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'an-nested-status-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, '.git'));
    const nested = join(dir, '项目 子目录');
    mkdirSync(nested);
    const root = custom ? join(dir, 'custom') : join(dir, '.agents', 'notes');
    writeNote(root);
    let current = nested;
    const call = await listen(t, dir, custom ? { notesRoot: root } : {}, {
      get: () => current,
      host: session => session.header.cwd === join(dir, 'plain-project') ? { id: 'remote', cwd: current } : undefined
    });
    const client = 'cwd=' + encodeURIComponent(nested);
    const queries = ['?session=notes-session&cwd=' + encodeURIComponent(dir), '?session=loading&' + client, '?' + client];
    for (const query of queries) {
      assert.equal((await call('status' + query)).available, true);
      assert.equal((await call('board' + query)).total, 1);
      assert.equal((await call('data' + query)).notes[0].sourceRoot, root);
      assert.equal((await call('note' + query + '&path=' + NOTE_ID)).root, root);
      assert.match(await call('ui' + query), /已有笔记/);
    }
    const expectUnavailable = async (query, reason, hint) => {
      assert.equal((await call('status' + query)).available, false);
      const ui = await call('ui' + query, 409);
      assert.ok(ui.includes(reason));
      assert.match(ui, hint);
      assert.doesNotMatch(ui, /正在等待会话加载|已有笔记/);
      assert.ok(!ui.includes(dir));
      for (const endpoint of ['board', 'data', 'note']) {
        const error = await call(endpoint + query + '&path=' + NOTE_ID, 409);
        assert.equal(error.reason, reason);
        assert.match(error.hint, hint);
        assert.ok(!Object.values(error).join(' ').includes(dir));
      }
    };
    await expectUnavailable('?session=plain-session&' + client, 'REMOTE_SESSION_CWD', /远程主机/);
    rmSync(nested, { recursive: true });
    for (const query of queries) await expectUnavailable(query, 'NO_NOTES_ROOT', /工作目录已失效/);
    current = dir;
    const moved = '?session=notes-session&' + client;
    assert.equal((await call('status' + moved)).available, true, '本地会话已移动，不受失效的客户端目录影响');
    assert.equal((await call('data' + moved)).notes[0].sourceRoot, root);
    writeFileSync(nested, '同名文件也不能当作工作目录');
    await expectUnavailable('?session=loading&' + client, 'NO_NOTES_ROOT', /工作目录已失效/);
  });
}

test('status: 配置覆盖的笔记根与 board 一致，不因默认目录空而隐藏', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'an-custom-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notesRoot = join(dir, 'custom-notes');
  const call = await listen(t, dir, { notesRoot });
  assert.equal((await call('status?session=notes-session')).available, false);
  writeNote(notesRoot);
  assert.equal((await call('status?session=notes-session')).available, true);
  assert.equal((await call('board?session=notes-session')).total, 1);
  assert.equal((await call('data?session=notes-session')).notes[0].customRoot, true);
});

test('status: 相对笔记根只展示当前工作树的自定义目录', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-relative-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'notes-project');
  const notesRoot = 'docs/decisions';
  let cwd = join(repo, 'src');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(repo, '.git'));
  writeNote(join(repo, '.agents', 'notes'));
  const call = await listen(t, dir, { notesRoot }, { get: () => cwd });
  const query = '?session=notes-session';
  assert.equal((await call('status' + query)).available, false);
  writeNote(join(repo, notesRoot));
  assert.equal((await call('status' + query)).available, true);
  assert.equal((await call('board' + query)).total, 1);
  const { notes } = await call('data' + query);
  assert.equal(notes[0].sourceRoot, join(repo, notesRoot));
  assert.equal(notes[0].customRoot, true);
  cwd = join(dir, 'plain-project');
  assert.equal((await call('status' + query)).available, false);
  assert.deepEqual((await call('data' + query)).notes, []);
});

test('status: 指向另一仓库标准同名目录的显式覆盖仍是自定义根', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-other-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notesRoot = join(dir, 'other', '.agents', 'notes');
  writeNote(notesRoot);
  const call = await listen(t, dir, { notesRoot });
  const payload = await call('data?session=notes-session');
  assert.equal(payload.notes[0].customRoot, true);
  assert.equal(payload.notes[0].sourceRoot, notesRoot);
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
  assert.ok(ui.includes('id="' + MARKDOWN_TABLE_PATCH_ID + '"'), '真实 /ui 必须同时包含 Markdown 表格补丁');
  const initial = ui.match(/window\.__agentNotesRevision = '([a-f0-9]{16})';/)[1];
  const inline = JSON.parse(ui.match(/window\.__INLINE_DATA__ = (.+);\n<\/script>/)[1]);
  assert.ok(inline[0].rawBody.includes('第一版'));
  assert.equal(inline[0].sourceRoot, notes);
  assert.equal(inline[0].currentWorktree, true);
  assert.equal(inline[0].customRoot, false);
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

test('真实扫描失败不发布空指纹、撤销标签或泄露路径；恢复和删除仍能同步', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-scan-error-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const call = await listen(t, dir);
  const root = join(dir, 'notes-project', '.agents', 'notes');
  const query = '?session=notes-session';
  const empty = await call('data' + query);
  assert.deepEqual(empty.notes, []);
  const file = writeNote(root);
  const initial = await call('data' + query);
  const conditional = 'data' + query + '&revision=' + initial.revision;
  assert.equal((await call('status' + query)).available, true);
  assert.notEqual(initial.revision, empty.revision);

  // 根变为普通文件会让 readdir 实际失败，提升权限也不能把它读成目录。
  rmSync(root, { recursive: true });
  writeFileSync(root, '不是笔记目录');
  for (const path of [conditional, 'data' + query + '&revision=' + empty.revision,
    'board' + query, 'note' + query + '&path=' + NOTE_ID, 'status' + query]) {
    const error = await call(path, 500);
    assert.equal(error.reason, 'BOARD_READ_FAILED');
    for (const key of ['available', 'revision', 'unchanged', 'notes', 'body']) assert.ok(!(key in error));
    const message = Object.values(error).join(' ');
    assert.ok(!message.includes(dir));
    assert.doesNotMatch(message, /ENOTDIR|scandir|\bstat\b/);
  }
  const ui = await call('ui' + query, 500);
  assert.match(ui, /BOARD_READ_FAILED/);
  assert.match(ui, /重试/);
  assert.ok(!ui.includes(dir));

  rmSync(root);
  writeNote(root);
  assert.equal((await call('status' + query)).available, true);
  assert.deepEqual(await call(conditional), { revision: initial.revision, unchanged: true });
  rmSync(file);
  assert.equal((await call('status' + query)).available, false);
  assert.equal((await call('board' + query)).exists, true);
  assert.deepEqual(await call(conditional), empty);
  assert.equal((await call('note' + query + '&path=' + NOTE_ID, 404)).error, 'note not found');
  rmSync(root, { recursive: true });
  assert.equal((await call('board' + query)).exists, false);
  assert.deepEqual(await call(conditional), empty);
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

test('ui: 读取异常与资源缺失保留 500/503，错误页可重试且不暴露路径', async t => {
  const server = createServer();
  const fail = () => { throw new Error('read failed at ' + tmpdir()); };
  registerBoardRoutes({ inject(_, mount) { mount({ webServer: { register({ handler }) { server.on('request', handler); } } }); } }, {
    notesRootFor: id => id === 'exception' ? fail() : [tmpdir()],
    readBoardHtml: fail
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  for (const [session, status] of [['exception', 500], ['asset', 503]]) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/agent-notes/ui?session=${session}`);
    assert.equal(res.status, status);
    assert.ok(res.headers.get('content-type').includes('text/html'));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const page = await res.text();
    assert.match(page, /笔记看板暂时读不到/);
    assert.match(page, /<button[^>]+>重试<[/]button>/);
    assert.doesNotMatch(page, /read failed|agent-notes-board.html/);
    assert.ok(!page.includes(tmpdir()));
  }
});
