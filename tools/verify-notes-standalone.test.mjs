/**
 * `tools/verify-notes.mjs` 在**独立仓库**里的可用性测试。
 *
 * ## 为什么单独一份，而不是并进 standalone.test.mjs
 *
 * `standalone.test.mjs` 里有一条「门禁脚本只依赖 Node 内置模块」，它检查
 * 三个脚本：`notes-coverage` / `notes-supersession` / `doc-budget`。
 *
 * **`verify-notes.mjs` 不在那三个里** —— 而它恰恰是唯一 import
 * `../lib/notes.js` 的那个。实测四种独立用法全部失败：
 *
 *   - 只拷 `tools/verify-notes.mjs` → `ERR_MODULE_NOT_FOUND`
 *   - 连 `lib/` 一起拷 → 去那个仓库的 `skills/` 找门禁脚本，找不到
 *   - **独立仓库自带 `.agents/skills/<技能名>/scripts`**（它真正有的形态）
 *     → **完全无视**，仍只去自己包里找
 *
 * 而 README 明确承诺「直接复用本仓库的 tools/verify-notes.mjs」。承诺与
 * 行为矛盾，且没有任何测试发现 —— 因为要测它得**真的在别的仓库里跑一遍**，
 * 而那件事没人做。
 *
 * ## 这份测试做什么
 *
 * 造四个真实场景（真建 git 仓库、真拷文件、真跑），逐个断言结果。
 * 真跑是必须的：静态检查「有没有 import ../lib/」看不出运行时行为，
 * 而这次的缺陷恰恰是「静态看着有问题、实际能不能跑要看运行时」。
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { SCRIPTS_DIR, scriptsDirCandidates } from '../lib/notes.js';

const ROOT = join(import.meta.dirname, '..');
const NODE = process.execPath;
const SANDBOXES = [];

process.on('exit', () => {
  for (const dir of SANDBOXES) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  }
});

/** 一篇结构合规的笔记。 */
const VALID_NOTE = [
  '# Agent Note: 独立仓库的笔记', '', 'Status: implemented', '',
  '## Problem', '', '要能验别的仓库。', '',
  '## Decision', '', '所以要真的跑一遍。', '',
  '## Alternatives considered', '', '静态检查不够。', '',
  '## Consequences', '', '得建临时仓库。', ''
].join('\n');

/**
 * 造一个带笔记的独立 git 仓库。
 *
 * @param {{ withSkill?: boolean, withTools?: boolean, withLib?: boolean }} [options] 要放哪些东西。
 * @returns {string} 沙箱目录。
 */
function sandbox(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'an-vn-'));
  SANDBOXES.push(dir);
  spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"other","type":"module","version":"0.0.0"}\n');

  const noteDir = join(dir, '.agents', 'notes', 'implemented', 'process');
  mkdirSync(noteDir, { recursive: true });
  writeFileSync(join(noteDir, '2026-01-01-x.md'), VALID_NOTE, 'utf8');

  if (options.withTools === true) {
    mkdirSync(join(dir, 'tools'), { recursive: true });
    cpSync(join(ROOT, 'tools', 'verify-notes.mjs'), join(dir, 'tools', 'verify-notes.mjs'));
  }
  if (options.withLib === true) {
    /* 拷**整个 lib 目录**，不是只拷 notes.js —— README 承诺的用法是
       `cp -r dsh-agent-notes/lib`，而 lib/notes.js 会 import 同目录的
       兄弟模块（archive-layout.js 等）。只拷一个文件时 import 会在
       模块解析阶段就炸掉，根本走不到「门禁脚本缺失」那条判据，
       那样测的就不是「缺门禁脚本」而是「模块没拷全」了。 */
    mkdirSync(join(dir, 'lib'), { recursive: true });
    cpSync(join(ROOT, 'lib'), join(dir, 'lib'), { recursive: true });
  }
  if (options.withSkill === true) {
    const scripts = join(dir, '.agents', 'skills', 'write-notes-like-deepseek', 'scripts');
    mkdirSync(scripts, { recursive: true });
    for (const name of ['verify-agent-note-tree.ts', 'verify-agent-note-format.ts',
      'verify-archived-agent-notes.ts', 'agent-note-tree.ts', 'archive-agent-note.ts']) {
      const src = join(ROOT, 'skills', 'agent-notes', 'scripts', name);
      if (existsSync(src)) cpSync(src, join(scripts, name));
    }
    writeFileSync(join(scripts, 'package.json'), '{"type":"module"}\n');
  }
  return dir;
}

/**
 * 在沙箱里跑 verify-notes.mjs。
 *
 * @param {string} dir 沙箱。
 * @param {string} entry 相对入口路径。
 * @param {Record<string,string>} [env] 额外环境变量。
 * @param {string[]} [args] 命令行参数。
 * @returns {{ code: number, out: string }} 结果。
 */
function run(dir, entry, env = {}, args = []) {
  const r = spawnSync(NODE, [entry, ...args], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env }
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

test('独立仓库：git 不可用时必须 exit 2，绝不改验本插件自己的笔记树', () => {
  /* 审计发现（`.probe/audit-tool-gates.md` 的发现 4）：`repoRoot()` 用
     `gitRoot.status === 0` 判「cwd 是仓库根」，于是 `status === null`
     （git 不可用 / ENOENT / 被信号杀）与「真的不是仓库」被混为一谈，
     一律回退到 PACKAGE_ROOT。后果不是报错，是**换了对象还报了绿**：
     在别的仓库里跑，指针一偏就去验本插件自己的笔记树，exit 0。

     这条用例用同一份夹具、同一个 cwd，只改 PATH 里有没有 git ——
     对照足够干净，`assert.doesNotMatch(/笔记门禁通过/)` 直接钉住
     「不许换个对象继续报绿」。 */
  const dir = sandbox({ withTools: true, withLib: true, withSkill: true });
  /* 故意写坏：缺 ## Alternatives considered，它本来就该被判红。 */
  writeFileSync(
    join(dir, '.agents', 'notes', 'implemented', 'process', '2026-01-01-x.md'),
    '# Agent Note: bad\n\nStatus: implemented\n\n## Problem\n\np\n',
    'utf8'
  );

  /* 对照：git 正常 → 必须红，并指名那篇违规笔记。 */
  const ok = run(dir, 'tools/verify-notes.mjs');
  assert.equal(ok.code, 1, `违规笔记必须判红，实际 ${ok.code}：\n${ok.out}`);
  assert.match(ok.out, /2026-01-01-x\.md/, `必须指名违规文件：\n${ok.out}`);

  /* 关键：git 不可用 ⇒ 无法判断是哪个仓库 ⇒ exit 2，且**不许**报通过。 */
  const noGit = run(dir, 'tools/verify-notes.mjs', { PATH: '' });
  assert.equal(noGit.code, 2,
    `git 不可用属「无法进行」，必须是 2（不是 1，更不是 0），实际 ${noGit.code}：\n${noGit.out}`);
  assert.doesNotMatch(noGit.out, /笔记门禁通过/,
    `绝不许换一份笔记树继续报绿：\n${noGit.out}`);
  assert.match(noGit.out, /无法判断当前目录属于哪个仓库|没有完成校验/,
    `必须说清本次没有完成校验：\n${noGit.out}`);
});

test('独立仓库：自带 .agents/skills/…/scripts 时必须真的验它自己的笔记', () => {
  /* 这是最关键的一条 —— 目标仓库**有自己的**门禁脚本（按 skill 模板，
     脚本与笔记同在 `.agents/skills/` 下），而旧实现只去自己包里找，
     于是「脚本就在眼前却看不见」，三条门禁全部报「脚本缺失」。 */
  const dir = sandbox({ withTools: true, withLib: true, withSkill: true });
  const result = run(dir, 'tools/verify-notes.mjs');

  assert.equal(result.code, 0, `应通过（exit=${result.code}）：\n${result.out}`);
  assert.match(result.out, /笔记门禁通过/, `必须报告通过：\n${result.out}`);
  /* 而且验的是**目标仓库**的笔记，不是本插件的 —— 计数应为 1。 */
  assert.match(result.out, /共 1 篇笔记/, `必须是目标仓库的 1 篇，不是本插件的：\n${result.out}`);
});

test('独立仓库：相对 AGENT_NOTE_ROOT 从选定的项目根解析，--root 从调用目录解析', () => {
  const project = sandbox({ withTools: true });
  const caller = join(project, 'src');
  const entry = join('..', 'tools', 'verify-notes.mjs');
  const env = { DSH_AGENT_NOTES_LIB: join(ROOT, 'lib', 'notes.js'), AGENT_NOTE_ROOT: 'docs/decisions' };
  for (const [base, text] of [[caller, VALID_NOTE], [project, VALID_NOTE.replace('## Decision', '')]]) {
    const dir = join(base, env.AGENT_NOTE_ROOT, 'implemented', 'process');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '2026-01-01-custom.md'), text);
  }
  const local = run(caller, entry, env, ['--root', '.']);
  assert.equal(local.code, 0, local.out);
  for (const args of [[], ['--root', '..']]) {
    const result = run(caller, entry, env, args);
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /2026-01-01-custom\.md.*## Decision/);
  }
});

test('独立仓库：包内门禁与旧版外部门禁都校验选定项目，不借用子目录笔记', async t => {
  const project = realpathSync(sandbox({ withTools: true, withLib: true, withSkill: true }));
  const caller = join(project, 'src');
  const entry = join('tools', 'verify-notes.mjs');
  const relative = 'docs/decisions';
  const invalid = VALID_NOTE.replace('## Decision', '');

  // 第二个外壳旁没有 lib。只复现 0.13.0 从进程目录解析覆盖的行为，三条门禁仍然真跑。
  mkdirSync(join(caller, 'tools'), { recursive: true });
  cpSync(join(project, entry), join(caller, entry));
  const external = join(project, 'external.mjs');
  writeFileSync(external, [
    "import { resolve } from 'node:path';",
    "import { runAllGates as check } from './lib/notes.js';",
    'export function runAllGates(options) {',
    '  const value = (options.notesRoot ?? process.env.AGENT_NOTE_ROOT)?.trim();',
    '  return check({ ...options, notesRoot: value ? resolve(value) : undefined });',
    '}'
  ].join('\n'));

  for (const projectValid of [false, true]) {
    await t.test(projectValid ? '项目合规，子目录违规' : '项目违规，子目录合规', () => {
      for (const [base, valid] of [[project, projectValid], [caller, !projectValid]]) {
        const folder = join(base, relative, 'implemented', 'process');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, '2026-01-01-custom.md'), valid ? VALID_NOTE : invalid);
      }
      const args = projectValid ? ['--root', '..'] : [];
      for (const [script, library] of [[join('..', entry), ''], [entry, external]]) {
        const result = run(caller, script, {
          AGENT_NOTE_ROOT: `  ${relative}  `,
          DSH_AGENT_NOTES_LIB: library
        }, args);
        assert.equal(result.code, projectValid ? 0 : 1, result.out);
        assert.ok(result.out.includes(join(project, relative)), result.out);
        if (projectValid) assert.match(result.out, /3 条全部 exit=0/);
        else assert.match(result.out, /2026-01-01-custom\.md.*## Decision/);
      }
    });
  }

  const blank = run(caller, entry, { DSH_AGENT_NOTES_LIB: external, AGENT_NOTE_ROOT: '  ' });
  assert.equal(blank.code, 0, blank.out);
  assert.ok(blank.out.includes(join(project, '.agents', 'notes')), blank.out);
});

test('独立仓库：只拷脚本时给出可操作指引，不许抛未捕获异常', () => {
  /* 只拷一个 CLI 外壳不该能跑门禁，但**必须说清该怎么办**。
     旧实现是静态 import，直接 ERR_MODULE_NOT_FOUND —— 一堆栈、
     没有一句「该拷什么」。 */
  const dir = sandbox({ withTools: false, withLib: false, withSkill: true });
  cpSync(join(ROOT, 'tools', 'verify-notes.mjs'), join(dir, 'verify-notes.mjs'));
  const result = run(dir, 'verify-notes.mjs');

  assert.equal(result.code, 2,
    `找不到实现属「无法进行」，退出码必须是 2 而非 1`
    + `（1 表示检查不通过，混用会让调用方把环境问题当成门禁红）：`
    + `\n实际 ${result.code}\n${result.out}`);
  assert.doesNotMatch(result.out, /at file:\/\/|at async |node:internal\/modules/,
    `不得抛未捕获异常堆栈：\n${result.out}`);
  assert.match(result.out, /runAllGates|lib\/notes\.js/, `必须说明缺什么：\n${result.out}`);
  assert.match(result.out, /cp -r|DSH_AGENT_NOTES_LIB/, `必须给出怎么办：\n${result.out}`);
});

test('独立仓库：退出码 2 表示「无法进行」，与「检查失败」区分', () => {
  /* 与 sync-upstream 的约定一致：2 = 环境问题，1 = 检查不通过。
     混用会让调用方把环境问题当成门禁红了。 */
  const dir = sandbox({ withTools: true, withLib: true, withSkill: false });
  const result = run(dir, 'tools/verify-notes.mjs');
  assert.equal(result.code, 1,
    `有笔记但门禁脚本缺失 = 检查不通过，应为 1（实际 ${result.code}）：\n${result.out}`);
});

test('独立仓库：脚本缺失时报错要列出找过哪些目录', () => {
  /* 独立仓库里最常见的是「脚本在技能目录下但名字对不上」。
     只报一个拼出来的路径会让人以为是文件真不存在。 */
  const dir = sandbox({ withTools: true, withLib: true, withSkill: false });
  const result = run(dir, 'tools/verify-notes.mjs');

  assert.match(result.out, /门禁脚本缺失/, `必须报脚本缺失：\n${result.out}`);
  assert.match(result.out, /已查找：/, '必须列出找过哪些目录');
  /* 候选全不存在时不能留空行 —— 「一个都没找到」本身就是关键信息。 */
  assert.doesNotMatch(result.out, /已查找：\s*\n/, '「已查找」不得为空行');
});

test('独立仓库：只拷 lib/notes.js（漏了兄弟模块）要说清该拷什么，不许抛裸模块错误', () => {
  /* lib/notes.js 会 import 同目录的兄弟模块（archive-layout.js 等）。
     只拷一个文件时，动态 import 在模块解析阶段就炸 ——
     旧实现把 ERR_MODULE_NOT_FOUND 原样抛给用户，只有一句 Node 的
     模块解析错误，看不出「你少拷了 lib 目录」。 */
  const dir = sandbox({ withTools: true, withSkill: true });
  mkdirSync(join(dir, 'lib'), { recursive: true });
  cpSync(join(ROOT, 'lib', 'notes.js'), join(dir, 'lib', 'notes.js'));

  const result = run(dir, 'tools/verify-notes.mjs');
  assert.equal(result.code, 2,
    `模块没拷全属「无法进行」，退出码必须是 2：\n实际 ${result.code}\n${result.out}`);
  assert.doesNotMatch(result.out, /at file:\/\/|at async |node:internal\/modules/,
    `不得抛未捕获异常堆栈：\n${result.out}`);
  assert.match(result.out, /加载失败/, `必须说明是加载失败：\n${result.out}`);
  assert.match(result.out, /cp -r/, `必须给出怎么办：\n${result.out}`);
});

test('本仓库：正常路径不受影响', () => {
  /* 多来源查找的第一候选必须仍然是本包 —— 否则会为了照顾别的仓库
     把自己的路径弄坏。 */
  const r = spawnSync(NODE, [join(ROOT, 'tools', 'verify-notes.mjs')], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true
  });
  assert.equal(r.status, 0, `本仓库必须照常通过：\n${r.stdout}${r.stderr}`);
  assert.match(`${r.stdout}`, /笔记门禁通过/);
});

test('scriptsDirCandidates：优先级是 显式 → 本包 → 目标仓库', () => {
  /* 显式指定必须排第一：用户显式说了就别猜。 */
  const explicit = join(tmpdir(), 'an-explicit-scripts-dir');
  mkdirSync(explicit, { recursive: true });
  const previous = process.env.AGENT_NOTE_SCRIPTS_DIR;
  process.env.AGENT_NOTE_SCRIPTS_DIR = explicit;
  try {
    const dirs = scriptsDirCandidates(ROOT);
    assert.equal(dirs[0], explicit, `显式指定必须排第一，实际 ${JSON.stringify(dirs)}`);
    assert.ok(dirs.includes(SCRIPTS_DIR), '本包目录也应在候选里（第二顺位）');
  } finally {
    if (previous === undefined) delete process.env.AGENT_NOTE_SCRIPTS_DIR;
    else process.env.AGENT_NOTE_SCRIPTS_DIR = previous;
    rmSync(explicit, { recursive: true, force: true });
  }
});

test('scriptsDirCandidates：能发现目标仓库里的技能脚本目录', () => {
  const dir = sandbox({ withSkill: true });
  const dirs = scriptsDirCandidates(dir);
  const found = dirs.some((d) => d.includes(join('.agents', 'skills')));
  assert.ok(found, `必须发现目标仓库的技能脚本目录，实际：${JSON.stringify(dirs)}`);
});

test('scriptsDirCandidates：认识 .agents/notes-scripts/（真实项目长出来的布局）', () => {
  /* sourin-flutter-spike 把门禁脚本放在 `.agents/notes-scripts/`，还把
     notes-coverage / notes-selftest 等项目专用脚本混在同一目录，所以迁不走。
     插件此前只认 `.agents/skills/<技能名>/scripts`，于是「脚本就在眼前却看不见」，
     那个仓库只能绕开插件自建一层壳 —— 规则从那一刻起就有两份。 */
  const dir = mkdtempSync(join(tmpdir(), 'an-layout-'));
  SANDBOXES.push(dir);
  try {
    mkdirSync(join(dir, '.agents', 'notes-scripts'), { recursive: true });
    const dirs = scriptsDirCandidates(dir);
    assert.ok(
      dirs.some((entry) => entry.split(String.fromCharCode(92)).join('/').endsWith('/.agents/notes-scripts')),
      `必须把 notes-scripts 列进候选，实际 ${JSON.stringify(dirs)}`
    );
    /* 官方目录优先：两者都在时不能让历史布局抢先。 */
    mkdirSync(join(dir, '.agents', 'skills', 'agent-notes', 'scripts'), { recursive: true });
    const both = scriptsDirCandidates(dir);
    const official = both.findIndex((entry) => entry.split(String.fromCharCode(92)).join('/').endsWith('/.agents/skills/agent-notes/scripts'));
    const legacy = both.findIndex((entry) => entry.split(String.fromCharCode(92)).join('/').endsWith('/.agents/notes-scripts'));
    assert.ok(official !== -1 && legacy !== -1, '两个候选都该在：' + JSON.stringify(both));
    assert.ok(official < legacy, '官方技能目录必须排在历史布局之前：' + JSON.stringify(both));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('独立仓库：GIT_DIR 等环境覆盖时不许退回包根（无法判断就失败关闭）', () => {
  /* CodeRabbit 在 PR #44 上点名：`GIT_DIR` 指错地方时 git 报的也是
     「not a git repository」，单凭这句话回退到包根，就会去验**本插件自己的**笔记树
     并报绿 —— 又回到「换了对象还报了绿」。覆盖存在时一律 exit 2。 */
  const dir = sandbox({ withTools: true, withLib: true, withSkill: true });
  const r = run(dir, 'tools/verify-notes.mjs', {
    GIT_DIR: join(dir, 'no-such-git-dir')
  });
  assert.equal(r.code, 2, `覆盖下无法判断仓库归属，必须 exit 2，实际 ${r.code}：\n${r.out}`);
  assert.doesNotMatch(r.out, /笔记门禁通过/, `不许换一份笔记树继续报绿：\n${r.out}`);
  assert.match(r.out, /GIT_DIR|无法判断当前目录属于哪个仓库/, `要说清原因：\n${r.out}`);
});
