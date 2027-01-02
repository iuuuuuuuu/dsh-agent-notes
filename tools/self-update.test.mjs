/** 更新只操作每例独立的真实临时副本，外部的 CDN、git 查询替换为离线夹具。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SKILL_COPY_DIR, UPDATE_SOURCE, scheduleSkillUpdate, updateSkillCopy } from '../lib/self-update.js';
import { mountHarness } from './harness.mjs';

const VERSION = '98.1.2';
const ORIGIN = `https://fastly.jsdelivr.net/gh/${UPDATE_SOURCE.slug}`;
const SOURCE = `${ORIGIN}@v${VERSION}`;
const MARKER = '.synced-version';
const REL = 'references/when-to-write.md';

/** 沙箱里所有文件的相对路径 → 内容。 */
function snapshot(dir) {
  const out = new Map();
  const walk = (base, rel) => {
    const entries = readdirSync(base, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(base, entry.name);
      const key = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(full, key);
      else out.set(key, readFileSync(full, 'utf8'));
    }
  };
  walk(dir, '');
  return out;
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'an-selfupd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'agent-notes');
  cpSync(SKILL_COPY_DIR, target, { recursive: true });
  rmSync(join(target, MARKER), { force: true });
  const remote = snapshot(target);
  const hashes = Object.fromEntries([...remote].map(([rel, content]) => [rel,
    `sha256:${createHash('sha256').update(content).digest('hex')}`]));
  const manifest = { version: 1, files: hashes, ref: 'a'.repeat(40) };
  const intent = { ref: manifest.ref, fileCount: remote.size };
  const pkg = { version: VERSION };
  const tag = { ...pkg };
  const calls = [];
  const http = t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url === `${ORIGIN}@main/package.json`) return Response.json(pkg);
    if (url === `${SOURCE}/package.json`) return Response.json(tag);
    if (url === `${SOURCE}/tools/upstream-manifest.json`) return Response.json(manifest);
    if (url === `${SOURCE}/upstream.json`) return Response.json(intent);
    const prefix = `${SOURCE}${UPDATE_SOURCE.prefix}/`;
    const content = url.startsWith(prefix) ? remote.get(url.slice(prefix.length)) : undefined;
    return content === undefined ? new Response('missing', { status: 404 }) : new Response(content);
  });
  const results = [];
  let updates = 0;
  const options = { targetDir: target, onResult: r => results.push(r), onUpdated: () => updates++ };
  const run = override => updateSkillCopy({ ...options, ...override });
  const write = (rel, text) => writeFileSync(join(target, rel), text);
  return { dir, target, remote, manifest, intent, pkg, tag, http, calls, results, options, run, write,
    get updates() { return updates; } };
}

test('self-update: 来源指向本仓库，不是原始上游', () => {
  /* 从本仓库拉是本项目的刻意选择：本仓库跟随原始上游合并，等于多一层
     人工审核 —— 原始上游改坏了可以在这里挡掉。
     这条断言防止有人「顺手」把它改回原始上游。 */
  assert.equal(UPDATE_SOURCE.slug, 'iuuuuuuuu/dsh-agent-notes');
  assert.equal(UPDATE_SOURCE.branch, 'main');
});

test('self-update: 内容一致和只检查都不写盘，错误的旧标记不能掩盖漂移', async t => {
  const box = sandbox(t);
  const before = snapshot(box.dir);
  const unchanged = join(box.target, 'SKILL.md');
  const initial = fs.statSync(unchanged).mtimeMs;
  assert.equal((await box.run()).status, 'current');
  assert.deepEqual(snapshot(box.dir), before);
  assert.equal(fs.statSync(unchanged).mtimeMs, initial);
  assert.equal(box.calls.length, 4, '摘要一致时只需版本与清单');
  box.write(MARKER, VERSION);
  box.write(REL, '# 篡改');
  const changed = snapshot(box.dir);
  const result = await box.run({ checkOnly: true });
  assert.deepEqual(result, { status: 'available', files: 1, version: VERSION });
  assert.deepEqual(snapshot(box.dir), changed);
  assert.equal(box.updates, 0);
  assert.deepEqual(box.results.at(-1), result);
  assert.deepEqual(await box.run(), { status: 'updated', files: 1, version: VERSION });
  assert.equal(box.updates, 1);
  assert.equal(readFileSync(join(box.target, REL), 'utf8'), box.remote.get(REL));
  assert.equal(fs.statSync(unchanged).mtimeMs, initial);
  assert.equal((await box.run({ checkOnly: true })).status, 'current');
  assert.ok(box.calls.every(url => url === `${ORIGIN}@main/package.json` || url.startsWith(`${SOURCE}/`)));
});

test('self-update: 禁用调度零请求；手动检查仍能使用，目标不存在也不创建', async t => {
  const box = sandbox(t);
  assert.equal(scheduleSkillUpdate({ ...box.options, enabled: false }), undefined);
  assert.deepEqual(box.results, [{ status: 'disabled' }]);
  assert.deepEqual(box.calls, []);
  const targetDir = join(box.dir, 'absent');
  assert.equal((await box.run({ checkOnly: true, targetDir })).status, 'available');
  assert.equal(existsSync(targetDir), false);
  assert.equal(box.updates, 0);
});

function mountOfflineCommand(box) {
  const { registered } = mountHarness({ stateFile: join(box.dir, 'state.json'),
    config: { autoUpdate: false, skillDir: box.target } });
  return rawInput => registered.commands[0].handler({ rawInput, agent: { id: 'preview' } });
}

test('self-update: 实际挂载默认离线，显式检查与状态共用结果且不写副本', async t => {
  const box = sandbox(t);
  const command = mountOfflineCommand(box);
  assert.match((await command('status')).text, /自动更新：关/);
  assert.deepEqual(box.calls, []);
  box.write(REL, '旧版');
  const before = snapshot(box.target);
  const result = await command('check-update');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /可更新.*1.*未写入/);
  assert.match((await command('status')).text, /自动更新：关.*可更新/);
  assert.deepEqual(snapshot(box.target), before);
  box.tag.version = '98.1.0';
  const failed = await command('check-update');
  assert.equal(failed.kind, 'error');
  assert.match(failed.text, /release-unavailable/);
  assert.match((await command('status')).text, /检查失败/);
  assert.deepEqual(snapshot(box.target), before);
});

test('self-update: 远端不可达时保留现有副本，不抛', async t => {
  const box = sandbox(t);
  const before = snapshot(box.target);
  box.http.mock.mockImplementation(async () => { throw Error('offline'); });
  assert.equal((await box.run()).status, 'failed');
  assert.deepEqual(snapshot(box.target), before);
  assert.ok(readFileSync(join(box.target, 'SKILL.md')).length > 0);
});

test('self-update: 禁止回退到旧版本或在缺失 tag 时回退到 main', async t => {
  const box = sandbox(t);
  box.write(REL, 'local');
  box.pkg.version = '0.0.0';
  assert.equal((await box.run()).reason, 'stale-version');
  box.pkg.version = VERSION;
  box.write(MARKER, '99.0.0');
  const before = snapshot(box.dir);
  assert.equal((await box.run()).reason, 'stale-version');
  box.tag.version = '99.0.0';
  assert.equal((await box.run()).reason, 'release-unavailable');
  box.pkg.version = '99.0.1';
  assert.equal((await box.run()).reason, 'release-unavailable');
  assert.deepEqual(snapshot(box.dir), before);
  assert.equal(box.updates, 0);
});

test('self-update: 清单里的路径穿越、大小写冲突、标记和无关目录被挡住', async t => {
  const box = sandbox(t);
  const before = snapshot(box.dir);
  for (const rel of ['../evil.md', '../../../evil.md', 'scripts/../evil.md', 'lib/update.js',
    'scripts/' + String.fromCharCode(92) + 'evil.md', MARKER, 'references/WHEN-TO-WRITE.md']) {
    box.manifest.files[rel] = box.manifest.files[REL];
    const result = await box.run();
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'unsafe-path', rel);
    delete box.manifest.files[rel];
  }
  assert.equal(existsSync(join(box.dir, 'evil.md')), false);
  assert.equal(existsSync(join(box.dir, '..', 'evil.md')), false);
  assert.deepEqual(snapshot(box.dir), before);
});

test('self-update: 不通过目录链接读写副本外的文件', async t => {
  const box = sandbox(t);
  const outside = join(box.dir, 'outside');
  fs.renameSync(join(box.target, 'references'), outside);
  fs.symlinkSync(outside, join(box.target, 'references'), 'junction');
  box.write(REL, 'outside');
  const before = snapshot(outside);
  assert.equal((await box.run()).reason, 'unsafe-path');
  assert.deepEqual(snapshot(outside), before);
});

test('self-update: 缺失必要文件、清单不完整、ref 错配均不可当成一致', async t => {
  const box = sandbox(t);
  const before = snapshot(box.dir);
  delete box.manifest.files['scripts/verify-agent-note-tree.ts'];
  assert.equal((await box.run()).reason, 'incomplete-manifest');
  box.intent.fileCount--;
  assert.equal((await box.run()).reason, 'incomplete-manifest');
  box.intent.ref = 'b'.repeat(40);
  assert.equal((await box.run()).reason, 'invalid-manifest');
  assert.deepEqual(snapshot(box.dir), before);
});

test('self-update: 部分文件拉不到或字节与快照不符时整批放弃', async t => {
  const box = sandbox(t);
  box.write(REL, '# 篡改');
  const before = snapshot(box.dir);
  const other = 'templates/rejected.md';
  box.remote.delete(other);
  const result = await box.run();
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /fetch-incomplete/);
  assert.deepEqual(snapshot(box.dir), before);
  box.remote.set(other, 'wrong snapshot');
  assert.equal((await box.run()).reason, 'digest-mismatch');
  assert.equal((await box.run({ checkOnly: true })).reason, 'digest-mismatch');
  assert.deepEqual(snapshot(box.dir), before);
  assert.equal(box.updates, 0);
});

async function assertRejectsIncompatibleRelease(t, drift, script = 'scripts/verify-agent-note-format.ts') {
  const box = sandbox(t);
  const raw = box.remote.get(script);
  const shifted = drift(raw);
  assert.notEqual(shifted, raw);
  const publish = text => {
    box.remote.set(script, text);
    box.manifest.files[script] = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  };
  box.write(MARKER, '0.0.1');
  box.write(REL, '要保留的旧文件');
  const before = snapshot(box.dir);
  publish(shifted);
  const preview = await box.run({ checkOnly: true });
  const result = await box.run();
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /补丁未命中.*升级插件/);
  assert.deepEqual(preview, result);
  assert.deepEqual(box.results, [preview, result]);
  assert.deepEqual(snapshot(box.dir), before);
  assert.deepEqual(readdirSync(box.dir), ['agent-notes']);
  assert.equal(box.updates, 0);

  // 旧更新器已装入不兼容的脚本时，摘要全相同也不能报 current；新发布仍可修复。
  box.write(script, shifted);
  box.write(REL, box.remote.get(REL));
  const command = mountOfflineCommand(box);
  const check = await command('check-update');
  assert.equal(check.kind, 'error');
  assert.match(check.text, /补丁未命中.*升级插件/);
  assert.match((await command('status')).text, /补丁未命中.*升级插件/);

  const compatible = `${raw}\n// release\n`;
  publish(compatible);
  assert.deepEqual(await box.run(), { status: 'updated', files: 1, version: VERSION });
  assert.equal(readFileSync(join(box.target, script), 'utf8'), compatible);
  assert.equal(readFileSync(join(box.target, MARKER), 'utf8').trim(), VERSION);
  assert.equal(box.updates, 1);
}

test('self-update: 单锚点漂移即使摘要匹配也拒绝整批，兼容后只更新发布原文', t => {
  return assertRejectsIncompatibleRelease(t, raw => raw.replace('): MaskedSource {', '): MaskedSource\n{'));
});

test('self-update: 围栏状态机漂移也要拒绝整批，兼容后仍然只写发布原文', t => {
  return assertRejectsIncompatibleRelease(t, raw => raw.replace('inFence = !inFence;', 'inFence = true;'));
});

test('self-update: 旧状态机仅在块注释里命中时，不写副本和标记，也不刷新', t => {
  const mask = /^    if \(inFence\) continue;[\s\S]*?^    const closeIdx = .*;$/m;
  return assertRejectsIncompatibleRelease(t, raw => raw.replace(mask,
    block => `/*\n${block}\n*/\n${block.replace('const openIdx =', 'const openIdx  =')}`));
});

test('self-update: 树门禁的目标解析锚点漂移时整批拒收，恢复后只写发布原文', t => {
  return assertRejectsIncompatibleRelease(t, raw => raw.replace('const fileTarget =', 'const fileTarget  ='),
    'scripts/verify-agent-note-tree.ts');
});

test('self-update: 标记提交发生真实 rename 错误时还原旧文件、移除新增文件并允许重试', async t => {
  const box = sandbox(t);
  box.write(MARKER, '0.0.1');
  box.write('SKILL.md', 'old');
  box.write(REL, 'local');
  rmSync(join(box.target, 'assets'), { recursive: true });
  const before = snapshot(box.dir);
  const rename = fs.renameSync;
  let observed;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(box.target, MARKER)) {
      observed = snapshot(box.target);
      return rename(from, box.target); // 目标为现有目录，触发真实文件系统错误。
    }
    return rename(from, to);
  });
  const result = await box.run();
  fault.mock.restore();
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'write-failed');
  assert.equal(observed.get('SKILL.md'), box.remote.get('SKILL.md'));
  assert.equal(observed.get(REL), box.remote.get(REL));
  assert.deepEqual(snapshot(box.dir), before);
  assert.equal(existsSync(join(box.target, 'assets')), false);
  assert.deepEqual(readdirSync(box.dir), ['agent-notes']);
  assert.equal(box.updates, 0);
  assert.equal((await box.run({ log: () => { throw Error('failure'); } })).status, 'updated');
  const after = snapshot(box.target);
  assert.equal(after.get(MARKER).trim(), VERSION);
  after.delete(MARKER);
  assert.deepEqual(after, box.remote);
  assert.equal(box.updates, 1);
});

test('self-update: 恢复本身失败保留备份，其他文件仍恢复且不通知刷新', async t => {
  const box = sandbox(t);
  box.write('SKILL.md', 'old entry');
  box.write(REL, 'old reference');
  const rename = fs.renameSync;
  let restoring = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(box.target, MARKER)) restoring = true;
    if (restoring && to !== join(box.target, 'SKILL.md')) return rename(from, box.target);
    return rename(from, to);
  });
  const result = await box.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'rollback-failed');
  const backup = readdirSync(box.dir).find(name => name.startsWith('.an-skill-update-'));
  assert.equal(readFileSync(join(box.dir, backup, REL), 'utf8'), 'old reference');
  assert.equal(readFileSync(join(box.target, 'SKILL.md'), 'utf8'), 'old entry');
  assert.equal(existsSync(join(box.target, MARKER)), false);
  assert.equal(box.updates, 0);
});

test('self-update: 下载期间改动同一目标会阻止过时计划覆盖新内容', async t => {
  const box = sandbox(t);
  box.write(REL, 'before');
  const first = box.remote.get(REL);
  const original = box.remote.get.bind(box.remote);
  t.mock.method(box.remote, 'get', name => {
    if (name === REL) box.write(REL, 'concurrent version');
    return original(name);
  });
  assert.equal((await box.run()).reason, 'target-changed');
  const content = readFileSync(join(box.target, REL), 'utf8');
  assert.equal(content, 'concurrent version');
  assert.notEqual(content, first);
  assert.equal(box.updates, 0);
});

test('self-update: scheduleSkillUpdate 立即返回，等待回调确认网络任务已收口', async t => {
  const box = sandbox(t);
  const before = snapshot(box.dir);
  let rejectFetch;
  const pending = new Promise((resolve, reject) => { rejectFetch = reject; });
  box.http.mock.mockImplementation(() => pending);
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const start = Date.now();
  const returned = scheduleSkillUpdate({ ...box.options, onResult: finish });
  assert.equal(returned, undefined);
  assert.ok(Date.now() - start < 100);
  assert.deepEqual(snapshot(box.dir), before);
  rejectFetch(Error('offline'));
  assert.equal((await finished).status, 'failed');
  assert.deepEqual(snapshot(box.dir), before);
});

test('sync-upstream: --auto 在 ref 未变但文件被改时也要纠正', async () => {
  /* 回归测试：--auto 原先只比对「上游 HEAD vs manifest.ref」，
     ref 相同就直接报「已是最新」放过。实测踩到：手动改坏 manifest 里
     某个文件的摘要后，--auto 报绿 —— 那是假绿，本地副本与记录已经不符。
     现在 ref 相同时会再校验本地文件与摘要，有出入仍走合并流程纠正。
     这条测试用纯净副本 + 打桩，跑真实脚本并核对退出码与结果。 */
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'an-auto-'));
  try {
    /* 只拷跑脚本所需的最小集合。 */
    cpSync('tools/sync-upstream.mjs', join(dir, 'tools', 'sync-upstream.mjs'));
    cpSync('lib/file-batch.js', join(dir, 'lib', 'file-batch.js'));
    cpSync('tools/upstream-manifest.json', join(dir, 'tools', 'upstream-manifest.json'));
    cpSync('skills/agent-notes', join(dir, 'skills', 'agent-notes'), { recursive: true });

    /* 篡改一个摘要，ref 保持不变。 */
    const manifestFile = join(dir, 'tools', 'upstream-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const victim = 'SKILL.md';
    const fake = `sha256:${'0'.repeat(64)}`;
    manifest.files[victim] = fake;
    writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    // 只在隔离子进程挂接两个网络边界。复用真实脚本、清单、源文件、退出码和写入路径。
    // 官方原文路径里仓库和技能同名，按固定提交下的技能目录提取相对路径。
    const preload = [
      "import child from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "import { readFileSync } from 'node:fs';",
      "const manifest = JSON.parse(readFileSync('tools/upstream-manifest.json'));",
      "const prefix = manifest.ref + '/skills/write-notes-like-deepseek/';",
      "child.spawnSync = (cmd, args) => ({ status: cmd === 'git' && args[0] === 'ls-remote' ? 0 : 1, stdout: manifest.ref });",
      'syncBuiltinESMExports();',
      "const files = ['scripts', 'templates', 'assets', 'references'].map(name => ({ name,",
      "  files: Object.keys(manifest.files).filter(p => p.startsWith(name + '/')).map(p => ({ name: p.split('/')[1], type: 'file' })) }));",
      "globalThis.fetch = async url => url.includes('data.jsdelivr.com')",
      "  ? Response.json({ files: [{ name: 'skills', files: [{ name: 'write-notes-like-deepseek', files }] }] })",
      "  : new Response(readFileSync('skills/agent-notes/' + url.split(prefix)[1]));"
    ].join('\n');
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'tools/sync-upstream.mjs', '--auto'
    ], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true
    });
    assert.equal(result.status, 0, `脚本应成功退出，实际 ${result.status}: ${result.stderr}`);
    assert.match(String(result.stderr), /与清单不符/, '必须报告本地与清单不符');

    /* 关键断言：假摘要必须被纠正回真实值。 */
    const after = JSON.parse(readFileSync(manifestFile, 'utf8'));
    assert.notEqual(after.files[victim], fake, '被篡改的摘要必须被纠正');
    assert.match(after.files[victim], /^sha256:[0-9a-f]{64}$/, '纠正后必须是合法摘要');
    const expected = `sha256:${createHash('sha256').update(readFileSync(join(dir, 'skills/agent-notes', victim))).digest('hex')}`;
    assert.equal(after.files[victim], expected);

    // 网络不可用也是确定的独立对照，不再把退出码 2 当作成功路径的替代。
    const offline = preload.replace('stdout: manifest.ref', "stdout: ''");
    const unavailable = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(offline)}`, 'tools/sync-upstream.mjs', '--auto'
    ], { cwd: dir, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    assert.equal(unavailable.status, 2, unavailable.stderr);
    assert.match(unavailable.stderr, /查不到上游 HEAD|无法校验/, '退出码 2 必须给出明确原因');
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, 'utf8')), after);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
