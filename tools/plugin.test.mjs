/**
 * 行为验证：真跑插件模块，不看代码像不像对的。
 *
 * 覆盖：
 *   1. 状态双持久化（全局 + 会话覆盖），重载后保持
 *   2. 真门禁：绿基线通过、故障注入必须失败、缺脚本必须失败
 *   3. 技能 provider 能解析 vendored SKILL.md 并剥掉 frontmatter
 *   4. 规范文本含关键判据
 *   5. 笔记树探测
 *
 * 每个断言都驱动真实路径（真写文件、真 spawn 子进程），不用桩替。
 */
import { strict as assert } from 'node:assert';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { createStateStore, resolveDshHome, expandHome } from '../lib/state.js';
import { runGate, runAllGates, stripNodeNoise, inspectTree, GATES, SCRIPTS_DIR } from '../lib/notes.js';
import { createSkillProvider, parseFrontmatter, readSkill, SKILL_FILE } from '../lib/skill.js';
import { buildPolicyText, POLICY_MARKERS } from '../lib/policy.js';

/** 造一个临时目录。 */
function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 造一篇结构正确的 implemented 笔记。 */
function validNote() {
  return [
    '# Agent Note: 探针决策',
    '',
    'Status: implemented',
    '',
    '## Problem',
    '问题陈述。',
    '',
    '## Decision',
    '决定内容。',
    '',
    '## Alternatives considered',
    '- **备选 A** — 它最强的理由是这样；未采用是因为那样。',
    '',
    '## Consequences',
    '- 收益与代价。',
    ''
  ].join('\n');
}

test('状态：默认关闭 —— 新老会话都要手动打开', () => {
  const dir = tempDir('notes-default-off-');
  const file = join(dir, 'state.json');
  try {
    const store = createStateStore({}, file);

    // 1. 什么都不设时，兜底必须是「关」。装上插件不能悄悄改变既有会话。
    assert.equal(store.effective('s1'), false, '未设置时默认必须是关');
    assert.equal(store.effective('never-seen-session'), false, '从没见过的会话也是关');

    // 2. 显式传兜底 true 时仍应尊重调用方（配置项 enabled:true 的通路）。
    assert.equal(store.effective('s1', true), true, '显式兜底 true 应生效');

    // 3. 全局设为开之后，未单独覆盖的会话跟随全局。
    store.setGlobal(true);
    assert.equal(store.effective('s1'), true, '跟随全局开');

    // 4. 会话级覆盖优先于全局。
    store.setSession('s1', false);
    assert.equal(store.effective('s1'), false, '会话覆盖优先');
    assert.equal(store.effective('s2'), true, '其他会话仍跟随全局');

    // 5. 重载后仍然默认关（新进程起来时不能变成开）。
    const reloaded = createStateStore({}, file);
    reloaded.setGlobal(false);
    assert.equal(reloaded.effective('brand-new'), false, '重载后新会话仍默认关');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态：全局默认与会话覆盖双持久化，重载后保持', () => {
  const dir = tempDir('notes-state-');
  const file = join(dir, 'state.json');
  try {
    const first = createStateStore({}, file);
    assert.equal(first.global(), undefined, '初始全局默认应为未设置');
    assert.equal(first.effective('s1', true), true, '未设置时应取兜底 true');

    first.setGlobal(false);
    assert.equal(first.global(), false);
    assert.equal(first.effective('s1', true), false, '全局 false 应生效');

    first.setSession('s1', true);
    assert.equal(first.effective('s1', true), true, '会话覆盖优先于全局');
    assert.equal(first.effective('s2', true), false, '其他会话仍跟随全局');

    // 真读文件，证明写盘发生。
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.global, false);
    assert.equal(onDisk.sessions.s1, true);

    // 重建 store（模拟重载），状态必须保持。
    const reloaded = createStateStore({}, file);
    assert.equal(reloaded.global(), false, '全局默认应跨重载保持');
    assert.equal(reloaded.session('s1'), true, '会话覆盖应跨重载保持');
    assert.equal(reloaded.effective('s1'), true);

    // reset 清除覆盖。
    reloaded.setSession('s1', null);
    assert.equal(reloaded.session('s1'), undefined);
    assert.equal(reloaded.effective('s1'), false, '清除后回到全局默认');
    const afterReset = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('s1' in afterReset.sessions, false, '清除必须真写盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态：Agent 对象与会话 id 都能归一', () => {
  const dir = tempDir('notes-state-');
  try {
    const store = createStateStore({}, join(dir, 'state.json'));
    const agent = { id: 'sess-xyz' };
    store.setSession(agent, false);
    assert.equal(store.session('sess-xyz'), false, '应为同一个键');
    assert.equal(store.sessionId(agent), 'sess-xyz');
    assert.equal(store.sessionId(undefined), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态：home 解析遵循 DSH_HOME 优先级', () => {
  const prev = process.env.DSH_HOME;
  try {
    // 未设置且无显式参数时，回退到 ~/.dsh。
    delete process.env.DSH_HOME;
    const fallback = resolveDshHome();
    assert.equal(fallback, join(expandHome('~'), '.dsh'), '缺省应为 ~/.dsh');

    process.env.DSH_HOME = 'D:/tmp-probe-home';
    assert.equal(resolveDshHome(), resolve('D:/tmp-probe-home'), 'DSH_HOME 必须生效');

    assert.equal(resolveDshHome('E:/explicit'), resolve('E:/explicit'), '显式参数优先于环境变量');

    // 空白覆盖不得把 home 解析到当前目录。
    process.env.DSH_HOME = '   ';
    assert.equal(resolveDshHome(), join(expandHome('~'), '.dsh'), '空白 DSH_HOME 视为未设置');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test('门禁：绿基线必须通过（真子进程）', async () => {
  const dir = tempDir('notes-green-');
  try {
    const notes = join(dir, '.agents', 'notes', 'implemented', 'architecture');
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, '2026-01-01-probe.md'), validNote(), 'utf8');
    // 造 .git 让仓库根解析到 dir。
    mkdirSync(join(dir, '.git'));

    const result = await runGate('format', { cwd: dir });
    assert.equal(result.exitCode, 0, `绿基线应 exit 0，实际 ${result.exitCode}\n${result.stdout}\n${result.stderr}`);
    assert.equal(result.passed, true);

    const tree = await runGate('tree', { cwd: dir });
    assert.equal(tree.exitCode, 0, `tree 应 exit 0，实际 ${tree.exitCode}\n${tree.stdout}\n${tree.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('门禁：故障注入必须真红（不是假绿）', async () => {
  const dir = tempDir('notes-red-');
  try {
    const base = join(dir, '.agents', 'notes', 'implemented');
    mkdirSync(join(base, 'architecture'), { recursive: true });
    mkdirSync(join(dir, '.git'));
    /* 先放一篇合法笔记作为基线。没有它的话，「清掉故障后应回到绿」这一步
       会变成零篇，被 NO_NOTES_YET 拦下 —— 那是空树保护在正常工作，不是
       门禁恒红。基线笔记让这一步测的才是「故障清掉后真能回头绿」。 */
    writeFileSync(join(base, 'architecture', '2026-01-01-base.md'), validNote(), 'utf8');

    // 故障 1：非法分类目录。
    mkdirSync(join(base, 'refactor'), { recursive: true });
    writeFileSync(join(base, 'refactor', '2026-01-02-bad.md'), validNote(), 'utf8');
    const illegal = await runGate('tree', { cwd: dir });
    assert.equal(illegal.exitCode, 1, '非法分类必须 exit 1');
    assert.equal(illegal.passed, false);
    assert.match(illegal.stdout + illegal.stderr, /unknown class folder|refactor/, '诊断应指向分类问题');
    rmSync(join(base, 'refactor'), { recursive: true, force: true });

    // 故障 2：缺 ## Alternatives considered。
    writeFileSync(join(base, 'architecture', '2026-01-03-noalt.md'),
      validNote().replace(/## Alternatives considered[\s\S]*?(?=## Consequences)/, ''), 'utf8');
    const noAlt = await runGate('format', { cwd: dir });
    assert.equal(noAlt.exitCode, 1, '缺备选方案必须 exit 1');
    assert.match(noAlt.stdout + noAlt.stderr, /Alternatives/, '诊断应指向备选方案');
    rmSync(join(base, 'architecture', '2026-01-03-noalt.md'), { force: true });

    // 故障 3：implemented 里出现提案标题。
    writeFileSync(join(base, 'architecture', '2026-01-04-prop.md'),
      validNote().replace('## Decision', '## Proposal'), 'utf8');
    const proposal = await runGate('format', { cwd: dir });
    assert.equal(proposal.exitCode, 1, '提案标题必须 exit 1');
    assert.match(proposal.stdout + proposal.stderr, /Proposal/, '诊断应指向提案标题');
    rmSync(join(base, 'architecture', '2026-01-04-prop.md'), { force: true });

    // 故障 4：文件名格式错。
    writeFileSync(join(base, 'architecture', 'wrong-name.md'), validNote(), 'utf8');
    const badName = await runGate('tree', { cwd: dir });
    assert.equal(badName.exitCode, 1, '坏文件名必须 exit 1');
    rmSync(join(base, 'architecture', 'wrong-name.md'), { force: true });

    // 复原后必须回到绿，证明红灯是被注入的故障造成的，不是脚本恒红。
    const restored = await runGate('format', { cwd: dir });
    assert.equal(restored.exitCode, 0, '清掉故障后必须回到绿 — 否则是恒红而非真门禁');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('门禁：未知门禁与全跑汇总语义', async () => {
  const dir = tempDir('notes-misc-');
  try {
    const unknown = await runGate('nope', { cwd: dir });
    assert.equal(unknown.passed, false, '未知门禁必须算失败');
    assert.match(String(unknown.reason), /未知门禁/);

    const all = await runAllGates({ cwd: dir });
    assert.equal(typeof all.passed, 'boolean');
    assert.equal(all.results.length, Object.keys(GATES).length, '全跑必须覆盖每条门禁');
    // 空目录**不再算通过**：脚本本身会 exit 0（"ok: 0 note(s)"），但从
    // 「我的笔记合规吗」的角度那是空的 —— 0 篇验过不等于验过了。
    // 旧断言是 all.passed === true，它把这个假绿固化了下来，已随修复一并纠正。
    assert.equal(all.passed, false, '空树必须判失败，不能拿空集当通过证明');
    for (const entry of all.results) {
      assert.match(String(entry.reason), /NO_NOTES_TREE/, `${entry.gate} 应说明是空树`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('技能：真读 vendored SKILL.md 并剥掉 frontmatter', async () => {
  assert.equal(existsSync(SKILL_FILE), true, `技能文件必须存在：${SKILL_FILE}`);
  const provider = createSkillProvider();
  const listed = await provider.list();
  assert.equal(listed.complete, true);
  assert.equal(listed.candidates.length, 1);
  const candidate = listed.candidates[0];
  assert.equal(candidate.name, 'agent-notes');
  assert.equal(candidate.invocation.modelInvocable, true);
  assert.equal(candidate.invocation.userInvocable, true);
  assert.equal(candidate.resourceBase.kind, 'directory');

  const definition = await provider.get(candidate);
  assert.equal(typeof definition.content, 'string');
  assert.ok(definition.content.length > 500, '正文不应为空');
  assert.equal(definition.content.startsWith('---'), false, '正文必须剥掉 frontmatter');
  assert.match(definition.content, /Agent Note|决策笔记|Note/, '正文应含方法论内容');
  assert.equal(typeof definition.description, 'string');
  assert.ok(definition.description.length > 10, '描述来自 frontmatter');
});

test('技能：frontmatter 解析对引号与无头都稳', () => {
  const quoted = parseFrontmatter('---\nname: x\ndescription: "带引号: 的说明"\n---\n正文');
  assert.equal(quoted.data.description, '带引号: 的说明');
  assert.equal(quoted.body, '正文');

  const headless = parseFrontmatter('# 没有头\n正文');
  assert.deepEqual(headless.data, {});
  assert.equal(headless.body, '# 没有头\n正文');
});

/**
 * 宿主 `@deepseek-ai/dsh-skill-filesystem` 用真 `yaml` 包读同一份 SKILL.md。
 * 两边对同一份文件理解不同时，模型看到的技能描述就不是文件里写的那个。
 *
 * 下面每条期望值都由 `yaml` 包的 parse() 实测得出（探针 `.probe/probe-vs-real-yaml.mjs`
 * 逐条比对 21/21 一致），不是按「我觉得 YAML 应该这样」手写的。
 */
test('技能：frontmatter 解析与宿主真 YAML 口径一致（值，不只是不崩）', () => {
  const cases = [
    ['普通标量', '决策笔记方法论'],
    ['双引号', '决策笔记方法论'],
    ['单引号', '决策笔记方法论'],
    ['行尾注释', '决策笔记'],
    ['引号+行尾注释', '决策笔记'],
    ['值里 # 前有空格 → 注释开始', 'issue'],
    ['值里 # 前无空格 → 属于值', 'issue#11'],
    ['引号里的 # 属于值', 'issue #11 已修'],
    ['块标量 | 保留换行', '第一行\n第二行\n'],
    ['块标量 > 折叠成一行', '第一行 第二行\n'],
    ['块标量 |- 去掉尾部换行', '第一行'],
    ['单引号内转义单引号', "it's fine"],
    ['双引号内转义换行', 'line\nbreak'],
    ['中文键名', '决策笔记']
  ];
  const rawOf = {
    普通标量: '---\nname: x\ndescription: 决策笔记方法论\n---\n正文',
    双引号: '---\nname: x\ndescription: "决策笔记方法论"\n---\n正文',
    单引号: "---\nname: x\ndescription: '决策笔记方法论'\n---\n正文",
    行尾注释: '---\nname: x\ndescription: 决策笔记 # 说明\n---\n正文',
    '引号+行尾注释': '---\nname: x\ndescription: "决策笔记" # 说明\n---\n正文',
    '值里 # 前有空格 → 注释开始': '---\nname: x\ndescription: issue #11 已修\n---\n正文',
    '值里 # 前无空格 → 属于值': '---\nname: x\ndescription: issue#11\n---\n正文',
    '引号里的 # 属于值': '---\nname: x\ndescription: "issue #11 已修"\n---\n正文',
    '块标量 | 保留换行': '---\nname: x\ndescription: |\n  第一行\n  第二行\n---\n正文',
    '块标量 > 折叠成一行': '---\nname: x\ndescription: >\n  第一行\n  第二行\n---\n正文',
    '块标量 |- 去掉尾部换行': '---\nname: x\ndescription: |-\n  第一行\n---\n正文',
    单引号内转义单引号: "---\nname: x\ndescription: 'it''s fine'\n---\n正文",
    双引号内转义换行: '---\nname: x\ndescription: "line\\nbreak"\n---\n正文',
    中文键名: '---\n名称: x\ndescription: 决策笔记\n---\n正文'
  };
  for (const [label, expected] of cases) {
    assert.equal(parseFrontmatter(rawOf[label]).data.description, expected, label);
  }
});

test('技能：YAML 拒绝的写法不得静默给出半截值', () => {
  /* `notes: write them` 在真 YAML 里是 BLOCK_AS_IMPLICIT_KEY 错误；宿主会整份忽略技能。 */
  const broken = parseFrontmatter('---\nname: x\ndescription: notes: write them\n---\n正文');
  assert.equal(broken.data.description, undefined, '不能把 "notes: write them" 当值收下');
  assert.ok(broken.warnings.length > 0, '必须报告，而不是安静地少一个字段');
  assert.match(broken.warnings.join(' '), /第 3 行/, '告警要指出行号，否则改不动');
});

test('技能：未建模的嵌套内容要报告，不得当成顶层键', () => {
  const nested = parseFrontmatter('---\nname: x\ndescription: 决策笔记\nmetadata:\n  author: someone\n---\n正文');
  assert.equal(nested.data.description, '决策笔记');
  assert.equal(nested.data.author, undefined, '缩进行不是顶层键');
  assert.match(nested.warnings.join(' '), /嵌套内容/, '本解析器不建模，必须说出来');
});

test('技能：真实 SKILL.md 解析出的描述就是文件里写的那一句', () => {
  const info = readSkill();
  assert.deepEqual(info.warnings, [], 'vendored SKILL.md 不该有任何解析告警');
  assert.ok(info.description.startsWith('Use when a change is non-trivial'), `实得 ${info.description}`);
  assert.equal(info.description.includes('#'), false, '描述里不该混进注释');
  assert.equal(info.description.includes('description:'), false, '描述里不该混进键名');
});

test('规范文本：含关键判据', () => {
  const text = buildPolicyText();
  for (const marker of POLICY_MARKERS) {
    assert.ok(text.includes(marker), `规范文本必须含 "${marker}"`);
  }
  assert.match(text, /非平凡/, '必须给出「非平凡改动」的判定');
  assert.match(text, /纯格式化|格式化/, '必须给出免写清单');
});

test('笔记树探测：计数与路径', () => {
  const dir = tempDir('notes-tree-');
  try {
    const root = join(dir, '.agents', 'notes');
    mkdirSync(join(root, 'implemented', 'architecture'), { recursive: true });
    mkdirSync(join(root, 'proposed', 'feature'), { recursive: true });
    writeFileSync(join(root, 'implemented', 'architecture', '2026-01-01-a.md'), validNote(), 'utf8');
    writeFileSync(join(root, 'proposed', 'feature', '2026-01-02-b.md'), validNote(), 'utf8');

    const info = inspectTree(root);
    assert.equal(info.exists, true);
    assert.equal(info.counts.implemented, 1);
    assert.equal(info.counts.proposed, 1);
    assert.equal(info.files.length, 2);
    /* `files` 是磁盘上所有 `.md`；`noteFiles` 只留门禁真会枚举的那些。
       两者在这份夹具里相等，所以下面必须再造一个散落件才有判别力。 */
    assert.equal(info.noteFiles.length, 2);
    assert.equal(info.strayFiles.length, 0);

    writeFileSync(join(root, '2026-01-03-stray.md'), '# 散落\n', 'utf8');
    const withStray = inspectTree(root);
    assert.equal(withStray.files.length, 3, '磁盘上一共三个 .md');
    assert.equal(withStray.noteFiles.length, 2, '笔记仍然只有两篇');
    assert.equal(withStray.strayFiles.length, 1, '第三个是散落件');
    assert.equal(withStray.counts.implemented, 1, '散落件不许污染生命周期计数');
    assert.equal(withStray.counts['2026-01-03-stray.md'], undefined,
      '散落件不许被当成一个生命周期目录');

    const missing = inspectTree(join(dir, 'nope'));
    assert.equal(missing.exists, false);
    assert.equal(missing.files.length, 0);
    /* 树不存在时字段也要齐全：少一个就会在空树上抛 TypeError，那是崩溃不是判红。 */
    assert.equal(missing.noteFiles.length, 0);
    assert.equal(missing.strayFiles.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('输出清洗：过滤 node 噪声但保留真实诊断', () => {
  const raw = [
    '(node:1) Warning: Module type of file is not specified',
    'Reparsing as ES module because module syntax was detected.',
    'To eliminate this warning, add "type": "module"',
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    'format: implemented/architecture/x.md — missing ## Alternatives considered'
  ].join('\n');
  const cleaned = stripNodeNoise(raw);
  assert.equal(cleaned.includes('Reparsing'), false, '噪声应被过滤');
  assert.match(cleaned, /missing ## Alternatives considered/, '真实诊断必须保留');
});

/**
 * 造一个只有一篇 implemented 笔记的临时仓库。
 *
 * @param {string} body 正文（`## Problem` 之后的内容）。
 * @returns {string} 仓库根。
 */
function maskingRepo(body) {
  const dir = mkdtempSync(join(tmpdir(), 'an-mask-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  const noteDir = join(dir, '.agents', 'notes', 'implemented', 'bug-fix');
  mkdirSync(noteDir, { recursive: true });
  writeFileSync(join(noteDir, '2026-01-01-x.md'), [
    '# Agent Note: masking fixture', '',
    'Status: implemented', '',
    '## Problem', '', body, '',
    '## Decision', '', 'd', '',
    '## Alternatives considered', '', 'a', '',
    '## Consequences', '', 'c', ''
  ].join('\n'), 'utf8');
  return dir;
}

const TREE_SCRIPT = join(SCRIPTS_DIR, GATES.tree);
const TREE_ANCHORS = ['const LINK_REGEX =', 'const fileTarget ='];
const CUSTOM_TREE = 'console.log("custom tree"); process.exitCode = 7;\n';

test('树门禁：按相对路径核对查询、百分号编码和成对括号，不能跳过缺失目标或改写原文', async t => {
  const dir = tempDir('an-tree-links-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notesRoot = join(dir, '.agents', 'notes');
  const base = join(notesRoot, 'implemented', 'process');
  mkdirSync(base, { recursive: true });
  const source = join(base, '2026-01-01-source.md');
  const plain = '2026-01-02-plain.md';
  const spaced = '2026-01-03-方案 #1.md';
  const angle = '2026-01-04-方案 (一).md';
  const pair = '2026-01-05-方案(二).md';
  const percent = '2026-01-06-%20.md'; // 解码两次会找错文件。
  const targets = [plain, spaced, angle, pair, percent].map(name => join(base, name));
  for (const file of targets) writeFileSync(file, validNote());
  const links = [plain, `./${plain}?view=full#problem`, `${encodeURIComponent(spaced)}#decision`,
    `<${angle}>`, `./${pair}?view=full#problem`, encodeURIComponent(percent)];
  const snapshot = () => ({
    paths: readdirSync(dir, { recursive: true }).sort(),
    files: [TREE_SCRIPT, source, ...targets].map(file => [statSync(file).mtimeMs, readFileSync(file)])
  });
  const check = async paths => {
    writeFileSync(source, validNote() + paths.map(path => `[目标](${path})`).join('\n'));
    const before = snapshot();
    const result = await runGate('tree', { cwd: dir, notesRoot });
    assert.equal(result.script, TREE_SCRIPT);
    assert.deepEqual(snapshot(), before, '执行期补丁只能作用于临时副本');
    return result;
  };
  const ok = await check(links);
  assert.equal(ok.exitCode, 0, ok.reason ?? ok.stderr);
  assert.equal(ok.passed, true);
  assert.match(ok.stdout, /ok: 6 note\(s\) tree and relative links verified/);

  // 同样的写法指向不存在的文件时，必须逐条报出完整目标，不能只认左括号前的部分。
  const missing = links.map(path => path.replace('2026-', '2025-'));
  const failed = await check(missing);
  assert.equal(failed.exitCode, 1, failed.reason ?? failed.stderr);
  assert.equal(failed.passed, false);
  assert.equal(failed.stderr.match(/target file does not exist/g)?.length, missing.length, failed.stderr);
  for (const target of missing) {
    const raw = target.replace(/^<|>$/g, '');
    assert.ok(failed.stderr.includes(`"${raw}" target file does not exist`), failed.stderr);
  }
});

test('树门禁：错误百分号编码不能借用同名字面文件通过，也不能伪装成目标缺失', async t => {
  const target = '2026-01-02-bad%zz.md';
  const dir = maskingRepo(`[错误编码](${target})`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '.agents', 'notes', 'implemented', 'bug-fix', target), validNote());
  const result = await runGate('tree', { cwd: dir, notesRoot: join(dir, '.agents', 'notes') });
  assert.equal(result.exitCode, 1, result.reason ?? result.stdout + result.stderr);
  assert.equal(result.passed, false);
  assert.ok(result.stderr.includes(target), result.stderr);
  assert.match(result.stderr, /invalid URL encoding/);
  assert.doesNotMatch(result.stderr, /target file does not exist|node:internal/);
});

test('树门禁：真实上游脚本的 LF 与 CRLF 补丁均幂等，任一锚点漂移或重复都不能部分应用', async () => {
  const { patchVendoredScript } = await import('../lib/vendored-patch.js');
  const patch = source => patchVendoredScript(GATES.tree, source);
  const raw = readFileSync(TREE_SCRIPT, 'utf8').replaceAll('\r\n', '\n');
  const fixed = patch(raw);
  assert.notEqual(fixed.code, raw, fixed.reason ?? '真实树脚本应有补丁');
  for (const eol of ['\n', '\r\n']) {
    const result = patch(raw.replaceAll('\n', eol));
    assert.equal(result.reason, undefined);
    assert.ok(result.applied.length > 0);
    assert.deepEqual(result.missed, []);
    assert.equal(result.code, fixed.code.replaceAll('\n', eol));
    const replay = patch(result.code);
    assert.equal(replay.reason, undefined);
    assert.deepEqual(replay.missed, []);
    assert.deepEqual(replay.applied, []);
    assert.equal(replay.code, result.code);
  }
  const malformed = [CUSTOM_TREE]; // 未识别的发布模板不可安装；独立自定义脚本的执行另测。
  for (const anchor of TREE_ANCHORS) {
    const line = raw.split('\n').find(text => text.includes(anchor));
    assert.ok(line, `上游锚点已变化：${anchor}`);
    const drift = line.replace(' =', '  =');
    for (const replacement of [drift, `${line}\n${line}`, `/*\n${line}\n*/\n${drift}`]) {
      malformed.push(raw.replace(line, () => replacement));
    }
  }
  for (const source of malformed) {
    const partial = patch(source);
    assert.ok(partial.missed.length > 0);
    assert.match(partial.reason, /补丁未命中.*升级插件/);
    assert.deepEqual(partial.applied, []);
    assert.equal(partial.code, source);
  }
});

test('树门禁：模板漂移时不启动子进程，独立的自定义脚本仍按自身退出码执行', async t => {
  const dir = maskingRepo('树门禁探针');
  const scripts = join(dir, 'scripts');
  const previous = process.env.AGENT_NOTE_SCRIPTS_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_NOTE_SCRIPTS_DIR;
    else process.env.AGENT_NOTE_SCRIPTS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(scripts);
  copyFileSync(join(SCRIPTS_DIR, 'agent-note-tree.ts'), join(scripts, 'agent-note-tree.ts'));
  const script = join(scripts, GATES.tree);
  process.env.AGENT_NOTE_SCRIPTS_DIR = scripts;
  const run = () => runGate('tree', { cwd: dir, notesRoot: join(dir, '.agents', 'notes') });
  writeFileSync(script, CUSTOM_TREE);
  const custom = await run();
  assert.equal(custom.script, script);
  assert.equal(custom.exitCode, 7, custom.reason ?? custom.stderr);
  assert.equal(custom.passed, false);
  assert.equal(custom.stdout.trim(), 'custom tree');

  // 独立检查的用法注释会提到脚本自己的名字；常用变量名也不能证明它来自上游。
  writeFileSync(script, `// 用法：node ${GATES.tree}\n${CUSTOM_TREE}`);
  const named = await run();
  assert.equal(named.exitCode, 7, named.reason ?? named.stderr);
  assert.equal(named.stdout.trim(), 'custom tree');
  writeFileSync(script, [
    'import { existsSync } from "node:fs";',
    'const agentNoteRoot = process.env.AGENT_NOTE_ROOT;',
    'console.log(agentNoteRoot);',
    'if (!existsSync(agentNoteRoot)) process.exitCode = 7;'
  ].join('\n'));
  const own = await run();
  assert.equal(own.exitCode, 0, own.reason ?? own.stderr);
  assert.equal(own.stdout.trim(), join(dir, '.agents', 'notes'));

  const raw = readFileSync(TREE_SCRIPT, 'utf8');
  for (const anchor of TREE_ANCHORS) {
    const drift = raw.replace(anchor, anchor.replace(' =', '  ='));
    assert.notEqual(drift, raw);
    const source = `console.log("started");\n${drift}`;
    writeFileSync(script, source);
    const failed = await run();
    assert.equal(failed.script, script);
    assert.equal(failed.stdout, '', '补丁失配时不得执行原脚本');
    assert.equal(failed.exitCode, null);
    assert.equal(failed.passed, false);
    assert.match(failed.reason, /补丁未命中.*升级插件/);
    assert.equal(readFileSync(script, 'utf8'), source);
  }
});

test('格式门禁：行内代码里的 `<!--` 不得被当成 HTML 注释（真实子进程）', async () => {
  /* 实测来源（sourin-flutter-spike，2026-10-22）：一篇**必须**写出 `<!--` 才能
     说明问题的笔记，因为这串字符出现在行内代码里、同行又没有结尾标记，
     vendored 的蒙版把后面每一行都当成注释 ⇒ 报「缺 ## Consequences」，
     而那一节明明在文件里。作者的第一反应只会是删掉证据去迁就工具。
     这是最坏的一种门禁缺陷：它诱导维护者销毁证据。
     *
     修法在执行期的临时副本上打补丁（vendored 原文件逐字节不变），
     这条用例走**真子进程**，断言补丁确实让结论变成绿。 */
  const dir = maskingRepo('正文里展示 `<!--` 这个语法，同行没有闭合标记。');
  try {
    const result = await runGate('format', {
      cwd: dir, notesRoot: join(dir, '.agents', 'notes')
    });
    assert.equal(result.passed, true,
      `行内代码里的 HTML 注释开头不该开注释：${result.stderr}`);
    assert.equal(result.exitCode, 0);
    /* 证据：磁盘上的 vendored 源码**仍然**是未打补丁的样子 ——
       绿是补丁带来的，不是上游本来就是对的。 */
    const vendored = readFileSync(
      join(import.meta.dirname, '..', 'skills', 'agent-notes', 'scripts', 'verify-agent-note-format.ts'),
      'utf8'
    );
    assert.match(vendored, /l\.indexOf\("<!--"\)/,
      'vendored 原文件必须保持未打补丁（哈希门禁在盯着），补丁只作用于临时副本');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('格式门禁：真正的未闭合注释仍然判红（补丁不许把真的遮罩一起放宽）', async () => {
  /* 对照组。补丁只让**行内代码**里的注释标记不参与状态机；
     正文里真的开了一个不闭合的 HTML 注释时，后面的 `## Consequences`
     本来就不该被算作小节 —— 这条必须继续红。 */
  const dir = maskingRepo('正常的散文行。\n\n<!-- 这里开了一个注释且永远不闭合\n');
  try {
    const result = await runGate('format', {
      cwd: dir, notesRoot: join(dir, '.agents', 'notes')
    });
    assert.equal(result.passed, false, '真未闭合的注释必须继续判红');
    assert.match(result.stderr, /missing one of \["## Consequences"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('格式门禁：围栏按字符和长度配对，示例不触发禁用标题也不补齐缺节', async t => {
  const dir = maskingRepo([
    '   ~~~~markdown', '~~~', '## Plan', '````', 'Status: proposed', '~~~~text', '## Proposal',
    '<!--', '   ~~~~~ \t', // 示例内的注释不延伸到正文；闭合标记允许更长。
    '````md', '```', '## Plan', '~~~~', '## Proposal', '```` other', '## Plan', '`````',
    '<!--', '~~~', '-->', // 注释内的标记不能另开围栏。
    '```含`的行不是反引号围栏'
  ].join('\n'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = () => runGate('format', { cwd: dir });
  const result = await run();
  assert.equal(result.exitCode, 0, result.reason ?? result.stderr);
  assert.match(result.stdout, /ok: 1 note\(s\)/);

  const file = join(dir, '.agents', 'notes', 'implemented', 'bug-fix', '2026-01-01-x.md');
  const source = validNote();
  writeFileSync(file, source.replace('## Alternatives considered', '~~~md\n## Alternatives considered\n~~~'));
  const missing = await run();
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /missing ## Alternatives considered/);
  writeFileSync(file, source + '\n~~chart\n## Plan\n');
  const outside = await run();
  assert.equal(outside.exitCode, 1);
  assert.match(outside.stderr, /banned in implemented: ## Plan/);
});

test('vendored 补丁：锚点对不上时必须报 missed（不许静默降级）', async () => {
  const { patchVendoredScript } = await import('../lib/vendored-patch.js');
  /* 拿真实源码打，确认两处都命中。 */
  const real = readFileSync(
    join(import.meta.dirname, '..', 'skills', 'agent-notes', 'scripts', 'verify-agent-note-format.ts'),
    'utf8'
  );
  const patched = patchVendoredScript('verify-agent-note-format.ts', real);
  assert.equal(patched.missed.length, 0, `真实源码应两处都命中：${patched.missed.join('；')}`);
  assert.equal(patched.applied.length, 2);

  // 两个锚点缺一不可；只有本插件写出的完整修正才可原样复用。
  const definition = 'function maskSource(raw: string): MaskedSource {';
  const moved = real.replace('): MaskedSource {', '): MaskedSource\n{');
  const scan = /^    if \(inFence\) continue;[\s\S]*?^    const closeIdx = .*;$/m;
  const rawScan = real.match(scan)[0];
  const fixedScan = patched.code.match(scan)[0];
  for (const source of [
    moved,
    `// ${definition}\n${moved}`,
    `/*\n${definition}\n*/\n${moved}`,
    real.replace('const openIdx =', 'const openIdx  ='),
    real.replace('inFence = !inFence;', 'inFence = true;'),
    real.replace(scan, `${rawScan}\n${rawScan}`),
    real.replace(scan, `${rawScan}\n${fixedScan}`),
    patched.code.replace(scan, `${fixedScan}\n${rawScan}`),
    patched.code.replace('function isEscaped(', 'function other(')
  ]) {
    const partial = patchVendoredScript(GATES.format, source);
    assert.ok(partial.missed.length > 0);
    assert.deepEqual(partial.applied, []);
    assert.ok(partial.code === source, '不能留下半套补丁');
  }
  for (const complete of [patched.code, patched.code.replaceAll('\n', '\r\n')]) {
    const replay = patchVendoredScript(GATES.format, complete);
    assert.deepEqual(replay.missed, []);
    assert.deepEqual(replay.applied, []);
    assert.ok(replay.code === complete, '不能重复注入辅助函数');
  }

  /* 上游改了这段代码的模拟：两处锚点都不在。 */
  const drift = patchVendoredScript('verify-agent-note-format.ts', 'function maskSource() {}\n');
  assert.equal(drift.applied.length, 0);
  assert.equal(drift.missed.length, 2,
    '锚点对不上必须如实报 missed —— 调用方要据此告警，缺陷才不会被悄悄放回来');
});

test('状态：写入失败不提交内存，无关删除不写，恢复后可以重试', t => {
  const dir = tempDir('an-state-rollback-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'target');
  const store = createStateStore({}, join(path, 'state.json'));
  let changes = 0;
  store.onChange(() => changes++);
  writeFileSync(path, 'not a directory');
  assert.throws(() => store.setSession('s', true));
  assert.throws(() => store.setGlobal(true));
  assert.throws(() => store.setPluginVersion('1.2.3'));
  assert.equal(store.session('s'), undefined);
  assert.equal(store.global(), undefined);
  assert.equal(store.pluginVersion(), undefined);
  assert.equal(store.removeSessions(['missing']), false);
  assert.equal(changes, 0);
  rmSync(path);
  assert.equal(store.setSession('s', true), true);
  store.setSession('t', false);
  assert.equal(store.removeSessions(['t', 's', 's']), true);
  assert.equal(changes, 3);
  assert.deepEqual(JSON.parse(readFileSync(store.file, 'utf8')).sessions, {});
  assert.equal(store.removeSessions(['t', 's']), false);
  assert.equal(changes, 3);
});
