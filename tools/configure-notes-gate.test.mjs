/**
 * `tools/configure-notes-gate.mjs` 的行为测试。
 *
 * 这个工具的职责只有一个：把目标仓库里那份**会自己漂移**的 vendored 门禁脚本
 * 升级到当前版本。所以测试也围着「会不会把别人的东西改坏」转 ——
 * 实测过两种真实形态：
 *   ① 目标仓库用的是旧技能名（`write-notes-like-deepseek`）；
 *   ② 目标仓库把某个脚本**刻意改过**（wt-port 修了「全零 sha 静默通过」）。
 * ② 若被贪心覆盖，就是拿「版本旧」换「把人家的修正抹掉」，比不升级更糟。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { buildPlan, resolveLayout } from './configure-notes-gate.mjs';
import { applyPlan } from '../lib/skill-plan.js';
import { inspectProjectSkillCopy, syncProjectSkillCopy } from '../lib/project-skill.js';

const ROOT = join(import.meta.dirname, '..');
const NODE = process.execPath;
const SOURCE_SKILL = join(ROOT, 'skills', 'agent-notes');

/**
 * 造一个最小仓库夹具。
 *
 * @param {(dir: string) => void} [setup] 附加布置。
 * @returns {string} 仓库根。
 */
function fixture(setup) {
  const dir = mkdtempSync(join(tmpdir(), 'an-cfg-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, '.agents', 'notes', 'implemented'), { recursive: true });
  if (setup !== undefined) setup(dir);
  return dir;
}

test('布局：有 notes-scripts 时沿用它，assets 放同级（build-board 按 ../assets 找模板）', () => {
  const dir = fixture((root) => mkdirSync(join(root, '.agents', 'notes-scripts'), { recursive: true }));
  try {
    const layout = resolveLayout(dir);
    assert.equal(layout.layout, 'notes-scripts');
    assert.equal(layout.scriptsDir, join(dir, '.agents', 'notes-scripts'));
    assert.equal(layout.assetsDir, join(dir, '.agents', 'assets'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('布局：已有完整技能目录时沿用它的名字（不许另建第二份）', () => {
  /* 实测 CloudeMusicX / route-deck 用的是旧技能名。另建 `agent-notes/` 会让同一仓库
     出现两份门禁脚本，「哪份生效」就成了隐式约定。 */
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'write-notes-like-deepseek', 'scripts');
    mkdirSync(scripts, { recursive: true });
    for (const name of ['agent-note-tree.ts', 'verify-agent-note-tree.ts',
      'verify-agent-note-format.ts', 'verify-archived-agent-notes.ts']) {
      writeFileSync(join(scripts, name), '// stub\n', 'utf8');
    }
  });
  try {
    const layout = resolveLayout(dir);
    assert.equal(layout.layout, 'skills/write-notes-like-deepseek');
    assert.ok(!existsSync(join(dir, '.agents', 'skills', 'agent-notes')), '不许另建第二份');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('布局：同时有 notes-scripts 与完整技能目录时，更新技能目录、不动分叉区', () => {
  /* wt-port 的真实形态：notes-scripts 里是**刻意的本地分叉**。 */
  const dir = fixture((root) => {
    mkdirSync(join(root, '.agents', 'notes-scripts'), { recursive: true });
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    for (const name of ['agent-note-tree.ts', 'verify-agent-note-tree.ts',
      'verify-agent-note-format.ts', 'verify-archived-agent-notes.ts']) {
      writeFileSync(join(scripts, name), '// stub\n', 'utf8');
    }
  });
  try {
    const layout = resolveLayout(dir);
    assert.equal(layout.layout, 'skills/agent-notes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('覆盖策略：与「未打补丁的原文」逐字相同 ⇒ 判定为旧副本，升级成打了补丁的版本', () => {
  const stock = readFileSync(join(SOURCE_SKILL, 'scripts', 'verify-agent-note-format.ts'), 'utf8');
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    /* 旧副本 = 未打补丁的原文（正是 4 个在用仓库里的形态）。 */
    writeFileSync(join(scripts, 'verify-agent-note-format.ts'), stock, 'utf8');
  });
  try {
    const plan = buildPlan(dir);
    const target = plan.files.find((file) => file.path.endsWith('verify-agent-note-format.ts'));
    assert.ok(target !== undefined, '应当计划写入格式门禁');
    assert.ok(target.patched.length > 0, '应当打上补丁');
    assert.ok(String(target.content).includes('blankInlineCode'), '写入的内容必须含补丁');
    assert.equal(plan.skipped.length, 0, '旧副本属于可安全升级，不该被跳过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('覆盖策略：本地改过的脚本默认跳过（不许拿「版本旧」换掉人家的修正）', () => {
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'verify-agent-note-format.ts'), '// 本地魔改：修了别的东西\n', 'utf8');
  });
  try {
    const plan = buildPlan(dir);
    const target = plan.files.find((file) => file.path.endsWith('verify-agent-note-format.ts'));
    assert.equal(target, undefined, '本地改过的文件不该进入写入计划');
    assert.equal(plan.skipped.length, 1, '必须如实报告被跳过的那一份');
    assert.match(plan.skipped[0].reason, /本地改过/);

    /* --force 才覆盖，且要让人知道自己在覆盖什么。 */
    const forced = buildPlan(dir, { forceVendored: true });
    assert.ok(forced.files.some((file) => file.path.endsWith('verify-agent-note-format.ts')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('端到端：配置之后，目标仓库自己的格式门禁必须接受「行内代码里的 HTML 注释标记」', () => {
  /* 这是这个工具存在的唯一理由。修复前那份脚本会把行内代码里的 `<!--` 当成真注释，
     把一篇合法笔记判成「缺小节」—— 真实项目因此删过笔记里的事实。 */
  const dir = fixture();
  try {
    const run = (script) => spawnSync(NODE, [script], { cwd: dir, encoding: 'utf8', windowsHide: true });
    /* 先配置。 */
    const configure = spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir], {
      encoding: 'utf8', windowsHide: true
    });
    assert.equal(configure.status, 0, `配置失败：${configure.stdout}${configure.stderr}`);

    /* 写一篇「必须写出 `<!--` 才能说明问题」的笔记。 */
    const noteDir = join(dir, '.agents', 'notes', 'implemented', 'bug-fix');
    mkdirSync(noteDir, { recursive: true });
    writeFileSync(join(noteDir, '2026-01-01-x.md'), [
      '# Agent Note: inline html comment marker', '', 'Status: implemented', '',
      '## Problem', '', '正文里展示 `<!--` 这个字面量，同行没有闭合标记。', '',
      '## Decision', '', 'd', '',
      '## Alternatives considered', '', 'a', '',
      '## Consequences', '', 'c', ''
    ].join('\n'), 'utf8');

    const result = run(join(dir, '.agents', 'skills', 'agent-notes', 'scripts', 'verify-agent-note-format.ts'));
    assert.equal(result.status, 0,
      `配置后必须接受这种笔记：\n${result.stdout}${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--check：配套落后时退出 1，配置好之后退出 0（可放进 CI 防漂移）', () => {
  const dir = fixture();
  try {
    const args = [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir, '--check'];
    const before = spawnSync(NODE, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(before.status, 1, '未配置时 --check 必须退 1');

    spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir], { encoding: 'utf8', windowsHide: true });
    const after = spawnSync(NODE, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(after.status, 0, `配置后 --check 必须退 0：${after.stdout}${after.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run 不落盘', () => {
  const dir = fixture();
  try {
    const r = spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir, '--dry-run'], {
      encoding: 'utf8', windowsHide: true
    });
    assert.equal(r.status, 0);
    assert.ok(!existsSync(join(dir, '.agents', 'skills', 'agent-notes', 'scripts')), '--dry-run 不许创建目录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('force 拆成两类：--force-tools 不会碰本地改过的 vendored 脚本', () => {
  /* 实测事故（2026-10-25）：我用一个 --force 同步工具，顺手把 route-deck 里
     **本地 fork 过的** verify-archived-agent-notes.ts 覆盖了（他们自己修了
     短名/长名路径问题）。只靠 --force 一个开关，等于把两种风险捆在一起。 */
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'verify-archived-agent-notes.ts'), '// 本地 fork：修了别的东西\n', 'utf8');
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools', 'notes-coverage.mjs'), '// 旧副本\n', 'utf8');
  });
  try {
    const plan = buildPlan(dir, { forceTools: true, withTools: true });
    const vendored = plan.files.find((file) => file.path.endsWith('verify-archived-agent-notes.ts'));
    assert.equal(vendored, undefined, '--force-tools 不许覆盖本地 fork 的 vendored 脚本');
    assert.ok(plan.skipped.some((item) => item.path.endsWith('verify-archived-agent-notes.ts')),
      '被跳过的 vendored 脚本必须出现在 skipped 里');
    assert.ok(plan.files.some((file) => file.path.split(String.fromCharCode(92)).join("/").endsWith('tools/notes-coverage.mjs')),
      '--force-tools 应当更新仓库级工具');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('force 拆成两类：--force-vendored 不会碰与当前版本不同的工具', () => {
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'verify-archived-agent-notes.ts'), '// 本地 fork\n', 'utf8');
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools', 'notes-coverage.mjs'), '// 旧副本\n', 'utf8');
  });
  try {
    const plan = buildPlan(dir, { forceVendored: true, withTools: true });
    assert.ok(plan.files.some((file) => file.path.endsWith('verify-archived-agent-notes.ts')),
      '--force-vendored 应当覆盖 vendored 脚本');
    assert.equal(plan.files.find((file) => file.path.split(String.fromCharCode(92)).join("/").endsWith('tools/notes-coverage.mjs')), undefined,
      '--force-vendored 不许覆盖仓库级工具');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function toolsProject(t) {
  const dir = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tools = join(dir, 'tools');
  mkdirSync(tools);
  const first = join(tools, 'notes-coverage.mjs');
  const last = join(tools, 'notes-supersession.mjs');
  writeFileSync(first, '原覆盖检查');
  return { dir, tools, first, last };
}

test('安装工具：提交前复查旧内容，保留计划外修改并撤回前面的安装', t => {
  const { dir, first, last } = toolsProject(t);
  writeFileSync(last, '旧检查');
  fs.chmodSync(first, 0o751);
  const mode = fs.statSync(first).mode & 0o777;
  const before = fs.readdirSync(dir, { recursive: true }).sort();
  const { files } = buildPlan(dir, { withTools: true, forceTools: true });
  const rename = fs.renameSync;
  let edited = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === first && !edited) {
      edited = true;
      writeFileSync(last, '用户刚修改');
    }
  });
  assert.throws(() => applyPlan(dir, files), /发生变化.*重新预览/);
  assert.equal(readFileSync(first, 'utf8'), '原覆盖检查');
  assert.equal(fs.statSync(first).mode & 0o777, mode);
  assert.equal(readFileSync(last, 'utf8'), '用户刚修改');
  assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before);
});

test('安装工具：新路径独占提交，恢复失败须保留可定位的原文件并继续撤回其他项', t => {
  const { dir, tools, first, last } = toolsProject(t);
  const { files } = buildPlan(dir, { withTools: true, forceTools: true });
  const link = fs.linkSync;
  const rename = fs.renameSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === last) writeFileSync(to, '用户刚新建', { flag: 'wx' });
    return link(from, to); // 复查与提交之间同名文件出现，触发真实的 EEXIST。
  });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === first && existsSync(last)) return rename(from, join(dir, 'missing', 'restore'));
    return rename(from, to);
  });
  assert.throws(() => applyPlan(dir, files), error => {
    assert.match(error.message, /EEXIST/);
    assert.match(error.message, /恢复.*失败.*ENOENT/);
    const [work] = fs.readdirSync(tools).filter(name => name.startsWith('.an-skill-sync-'));
    const backup = join(tools, work, 'notes-coverage.mjs.bak');
    assert.ok(error.message.includes(backup));
    assert.equal(readFileSync(backup, 'utf8'), '原覆盖检查');
    return true;
  });
  assert.equal(readFileSync(last, 'utf8'), '用户刚新建');
  assert.deepEqual(fs.readdirSync(join(dir, '.agents')), ['notes']);
  assert.ok(existsSync(join(dir, '.agents', 'notes', 'implemented')));
});

test('被跳过的文件必须在输出里逐条出现（否则 --check 的「已是最新」是假绿）', () => {
  /* 实测教训：把 fork 还原之后跑 --dry-run，只看到「一致 9，需更新 0」，
     完全看不出那份 fork 被跳过、更看不出它存在。 */
  const dir = fixture((root) => {
    const scripts = join(root, '.agents', 'skills', 'agent-notes', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'verify-archived-agent-notes.ts'), '// 本地 fork\n', 'utf8');
  });
  try {
    const r = spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir, '--dry-run'], {
      encoding: 'utf8', windowsHide: true
    });
    assert.equal(r.status, 0);
    const out = `${r.stdout}${r.stderr}`;
    assert.match(out, /跳过 1/, `汇总行要带跳过数量：${out}`);
    assert.match(out, /verify-archived-agent-notes\.ts/, `要指名被跳过的是哪个文件：${out}`);
    assert.match(out, /--force-vendored/, `要告诉人怎么强制覆盖：${out}`);

    const check = spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir, '--check'], {
      encoding: 'utf8', windowsHide: true
    });
    assert.match(`${check.stdout}${check.stderr}`, /未被检查/,
      '--check 必须说明「有文件按规则未被检查」，不能只说已是最新');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('双入口：配置后预览无改动；重复应用不重写，项目门禁保留格式补丁', () => {
  const dir = fixture();
  try {
    const configure = (...args) => spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'),
      '--root', dir, ...args], { encoding: 'utf8', windowsHide: true });
    const first = configure();
    assert.equal(first.status, 0, first.stderr);
    const skill = join(dir, '.agents', 'skills', 'agent-notes');
    const format = join(skill, 'scripts', 'verify-agent-note-format.ts');
    const patched = readFileSync(format, 'utf8');
    assert.match(patched, /blankInlineCode/);
    assert.equal(inspectProjectSkillCopy(dir).behind, false);
    assert.deepEqual(syncProjectSkillCopy(dir, { dryRun: true }).written, []);
    assert.deepEqual(syncProjectSkillCopy(dir).written, []);
    assert.equal(readFileSync(format, 'utf8'), patched);
    const second = configure();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /已写入 0 个文件/);
    const forks = ['SKILL.md', 'assets/agent-notes-board.html', 'references/verification.md', 'templates/proposed.md'];
    for (const rel of forks) writeFileSync(join(skill, rel), `保留：${rel}`);
    const local = configure('--force-vendored');
    assert.equal(local.status, 0, local.stderr);
    assert.match(local.stdout, /跳过 4/);
    for (const rel of forks) assert.equal(readFileSync(join(skill, rel), 'utf8'), `保留：${rel}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('双入口：旧技能名、Claude 和 notes-scripts 不新建第二份，子目录继承所在仓库', () => {
  for (const rel of ['.agents/skills/write-notes-like-deepseek', '.claude/skills/agent-notes',
    '.claude/skills/write-notes-like-deepseek', '.agents/notes-scripts']) {
    const dir = fixture();
    try {
      const target = join(dir, rel);
      const legacy = rel.endsWith('notes-scripts');
      const script = join(legacy ? target : join(target, 'scripts'), 'verify-agent-note-format.ts');
      mkdirSync(target, { recursive: true });
      if (!legacy) writeFileSync(join(target, 'SKILL.md'), '---\nname: write-notes-like-deepseek\n---\n项目正文\n');
      const apply = spawnSync(NODE, [join(ROOT, 'tools', 'configure-notes-gate.mjs'), '--root', dir],
        { encoding: 'utf8', windowsHide: true });
      assert.equal(apply.status, 0, apply.stderr);
      assert.match(readFileSync(script, 'utf8'), /blankInlineCode/);
      const child = join(dir, 'src');
      mkdirSync(child);
      const before = inspectProjectSkillCopy(child);
      assert.equal(before.present, true, rel);
      assert.deepEqual(before.protected, legacy ? [] : ['SKILL.md']);
      assert.deepEqual(syncProjectSkillCopy(child, { dryRun: true }).written, []);
      rmSync(script);
      const applied = syncProjectSkillCopy(child);
      assert.deepEqual(applied.written, [`${legacy ? 'notes-scripts' : 'scripts'}/verify-agent-note-format.ts`]);
      assert.match(readFileSync(script, 'utf8'), /blankInlineCode/);
      assert.equal(existsSync(join(dir, '.agents', 'skills', 'agent-notes')), false);
      assert.equal(existsSync(join(dir, '.agents', 'SKILL.md')), false);
      assert.deepEqual(syncProjectSkillCopy(child).written, []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

function isolatedBundle(dir) {
  const pkg = join(dir, 'bundle');
  const source = join(pkg, 'skills', 'agent-notes');
  mkdirSync(join(pkg, 'skills'), { recursive: true });
  cpSync(SOURCE_SKILL, source, { recursive: true });
  for (const file of ['tools/configure-notes-gate.mjs', 'lib/skill-plan.js', 'lib/file-batch.js',
    'lib/skill.js', 'lib/vendored-patch.js']) {
    const dest = join(pkg, file);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(ROOT, file), dest);
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module' }));
  const run = (...args) => spawnSync(NODE, [join(pkg, 'tools', 'configure-notes-gate.mjs'), '--root', dir, ...args],
    { encoding: 'utf8', windowsHide: true });
  return { pkg, source, run };
}

const gateTools = ['notes-coverage.mjs', 'notes-supersession.mjs'];
for (const missing of gateTools) {
  test(`隔离安装包：--with-tools 缺少 ${missing} 时拒绝整批，补齐后可重试`, t => {
    const dir = fixture();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { pkg, run } = isolatedBundle(dir);
    const copyTool = name => cpSync(join(ROOT, 'tools', name), join(pkg, 'tools', name));
    for (const name of gateTools) if (name !== missing) copyTool(name);
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    for (const flags of [[], ['--check'], ['--dry-run']]) {
      const failed = run('--with-tools', ...flags);
      assert.equal(failed.status, 2, `${failed.stdout}${failed.stderr}`);
      assert.match(failed.stderr, /配置配套失败/);
      assert.ok(failed.stderr.includes(missing), failed.stderr);
      assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before);
    }

    copyTool(missing);
    const installed = run('--with-tools');
    assert.equal(installed.status, 0, installed.stderr);
    for (const name of gateTools) {
      assert.deepEqual(readFileSync(join(dir, 'tools', name)), readFileSync(join(pkg, 'tools', name)));
    }
    assert.equal(run('--with-tools', '--check').status, 0);
  });
}

test('隔离安装包：自更新标记不下发，补丁锚点失效时配置失败且不写半套文件', () => {
  const dir = fixture();
  try {
    const { source, run } = isolatedBundle(dir);
    const target = join(dir, '.agents', 'skills', 'agent-notes');
    writeFileSync(join(source, '.synced-version'), 'local-version');
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(existsSync(join(dir, 'tools')), false, '未指定 --with-tools 时，安装包可不含仓库级工具');
    assert.equal(run('--check').status, 0);
    assert.equal(existsSync(join(target, '.synced-version')), false);
    const format = 'scripts/verify-agent-note-format.ts';
    const patched = readFileSync(join(target, format), 'utf8');
    rmSync(join(target, 'SKILL.md'));
    writeFileSync(join(source, format), '// 上游改动，已无原锚点');
    const failed = run();
    assert.equal(failed.status, 2);
    assert.match(failed.stderr, /补丁未命中/);
    assert.equal(existsSync(join(target, 'SKILL.md')), false, '整个计划验证完成前不得补写');
    assert.equal(readFileSync(join(target, format), 'utf8'), patched);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('同步不沿目录链接把配套写到目标项目以外', () => {
  const dir = fixture();
  const outside = fixture();
  try {
    const skill = join(dir, '.agents', 'skills', 'agent-notes');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '# local');
    symlinkSync(outside, join(skill, 'templates'), 'junction');
    assert.throws(() => syncProjectSkillCopy(dir), /拒绝同步/);
    assert.throws(() => buildPlan(dir, { forceVendored: true }), /拒绝同步/);
    assert.equal(existsSync(join(outside, 'proposed.md')), false);
    assert.equal(existsSync(join(skill, 'scripts')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
