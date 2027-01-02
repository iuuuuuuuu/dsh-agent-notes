import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { queryNotes } from '../lib/knowledge.js';
import { buildInlineData, hasAgentNotes, noteCacheStats, parseNote } from '../lib/board.js';
import { inspectMarkdown, markdownCacheStats } from '../lib/health.js';
import { execFileSync } from 'node:child_process';
import { setImmediate as flush } from 'node:timers/promises';
import { mountHarness, tempState, emit } from './harness.mjs';

const first = 'implemented/feature/2025-01-01-first.md';
const second = 'implemented/feature/2025-01-02-second.md';
const archive = 'archived/feature/2025-01-03-archive.md';

function setup(t) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'an-knowledge-'));
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }));
  const root = join(repoRoot, '.agents', 'notes');
  function write(id, contents) {
    const path = join(root, id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  function note(id, title, text) {
    write(id, [
      `# Agent Note: ${title}`, '', `Status: ${id.split('/')[0]}`, '',
      '## Problem', '场景需要', '', '## Decision', '', text, '',
      '## Alternatives considered', '替代项', '', '## Consequences', '后果内容', ''
    ].join('\n'));
  }
  const run = (action, args = {}) => {
    const value = queryNotes(action, { root, repoRoot, ...args });
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value, '工具结果必须可无损 JSON 往返');
    return value;
  };
  return { root, repoRoot, note, run, write };
}

test('可见性：没有宿主和第三方依赖时入口可加载，两种状态探测均不解析正文', t => {
  const { note, root, repoRoot } = setup(t);
  note(first, '可见', '正文');
  cpSync(join(import.meta.dirname, '..', 'lib'), join(repoRoot, 'lib'), { recursive: true });
  writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  execFileSync(process.execPath, ['--input-type=module', '-e', [
    "import assert from 'node:assert/strict';",
    "import { apply } from './lib/index.js';",
    "import { hasAgentNotes } from './lib/board.js';",
    "import { projectUsesNotes } from './lib/project-skill.js';",
    "assert.equal(typeof apply, 'function');",
    'const root = process.argv[1];',
    'assert.equal(hasAgentNotes(root), true);',
    'assert.equal(hasAgentNotes(root, { strict: true }), true);',
    'assert.equal(projectUsesNotes(process.cwd(), () => [root]), true);'
  ].join('\n'), root], { cwd: repoRoot, windowsHide: true });
  assert.equal(hasAgentNotes(root), true);
  assert.equal(buildInlineData(root)[0].decision, '正文', '轻量缓存能升级为完整解析结果');
  const file = join(root, first);
  assert.equal(hasAgentNotes(file), false);
  assert.throws(() => hasAgentNotes(file, { strict: true }), { code: 'ENOTDIR' });
  assert.throws(() => buildInlineData([root, file]), { code: 'ENOTDIR' });
  assert.deepEqual(buildInlineData(join(repoRoot, 'missing')), []);
});

test('检索：多词同篇命中、标题优先、分页与生命周期过滤，原文不进列表', t => {
  const { note, run } = setup(t);
  note(first, 'Cache 事务', '共用索引');
  note(second, '事务', 'cache 索引');
  note(archive, 'Cache 事务', '旧索引');
  note(first.replace('.md', '.zh.md'), 'Cache 事务', '旁挂索引');
  const result = run('search', { query: 'CACHE 索引', limit: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.items[0].id, first);
  assert.equal('rawBody' in result.items[0], false);
  assert.equal(run('search', { query: 'CACHE 索引', offset: result.nextOffset }).items[0].id, second);
  assert.equal(run('search', { query: 'CACHE 不存在' }).total, 0);
  assert.equal(run('search', { cls: 'process' }).total, 0);
  assert.equal(run('search', { lifecycle: 'archived' }).items[0].id, archive);
  assert.match(run('read', { id: archive }).content, /旧索引/);
  assert.equal(run('search', { limit: 10000 }).limit, 50);
  assert.equal(run('search', { offset: -1 }).ok, false);
  note(first, '改后标题', '正文更新');
  assert.equal(run('search', { query: '正文更新' }).items[0].id, first);
});

test('读取：仅按已知 id；不把围栏当章节，码点分页可重组', t => {
  const { note, run, root } = setup(t);
  const body = '首😀行\n\n```md\n## Problem\n```\n尾行';
  note(first, '标题', body);
  const result = run('read', { id: first, section: 'decision', limit: 2 });
  assert.equal(result.content, '首😀');
  assert.equal(result.content + run('read', { id: first, section: '决策', offset: result.nextOffset }).content, body);
  assert.equal(run('read', { id: first, section: 'alternatives' }).content, '替代项');
  assert.equal(run('read', { id: first, section: '.*' }).ok, false);
  assert.equal(run('read', { id: first, limit: 99999 }).limit, 12000);
  const cn = 'proposed/feature/2026-02-01-example.md';
  note(cn, '中文标题', '中文正文');
  const file = join(root, cn);
  writeFileSync(file, readFileSync(file, 'utf8').replace('## Decision', '## 提案'));
  assert.equal(run('read', { id: cn, section: 'decision' }).content, '中文正文');
  for (const id of ['../secret.md', '/etc/passwd', './' + first]) assert.equal(run('read', { id }).ok, false);
});

test('单篇读取：工具逐页只访问点名的正文，随后完整扫描仍能解析其他笔记和链接', async t => {
  const box = setup(t);
  const body = '首😀末'.repeat(17);
  box.note(first, '点名', body);
  box.note(second, '同目录', '[引用](2025-01-01-first.md)');
  box.note(first.replace('feature', 'testing'), '另一类同名', '测试');
  box.note(archive, '旧篇', '归档');
  const main = sessionBox(t, box, { mode: 'always' });
  const before = noteCacheStats();
  const sections = markdownCacheStats();
  let content = '', offset = 0;
  for (let i = 0; i < 17; i++) {
    const page = await main.call('read', { id: first, section: '决定', offset, limit: 3 });
    assert.equal(page.id, first);
    assert.equal(page.total, 51);
    content += page.content;
    offset = page.nextOffset;
  }
  assert.equal(offset, null);
  assert.equal(content, body);
  assert.equal(noteCacheStats().misses - before.misses, 1);
  assert.equal(noteCacheStats().hits - before.hits, 16);
  assert.equal(markdownCacheStats().misses - sections.misses, 1);
  assert.equal(markdownCacheStats().hits - sections.hits, 16);

  const rows = buildInlineData(box.root);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.find(row => row.id === second).outLinks, [first]);
  assert.equal(noteCacheStats().misses - before.misses, 4);
});

test('单篇读取：每次核实精确标识、分类和大小，改名与等长替换不能返回旧内容', t => {
  const { note, run, root, write } = setup(t);
  const read = (id, extra = {}) => run('read', { id, section: 'decision', ...extra });
  note(first, '标题', '旧值');
  const sidecar = first.replace('.md', '.zh.md');
  const docs = 'implemented/feature/README.md';
  const unknown = first.replace('feature', 'unknown');
  const other = first.replace('implemented', 'other');
  for (const id of [sidecar, docs, unknown, other]) note(id, '不可单读', '正文');
  write(second, 'x'.repeat(256 * 1024 + 1));
  const before = noteCacheStats();
  for (const id of [undefined, first.replace('first', 'First'), first + '/', sidecar, docs, unknown, other, second]) {
    assert.equal(read(id).ok, false, id);
  }
  assert.deepEqual(noteCacheStats(), before);
  assert.equal(read(first, { cls: 'bug-fix' }).ok, false);
  assert.equal(read(first, { lifecycle: 'archived' }).ok, false);
  assert.match(read(first, { root: join(root, first) }).error, /笔记根/);

  const moved = first.replace('first', '新的 名称');
  const path = join(root, first);
  const time = 1700000000;
  utimesSync(path, time, time);
  assert.equal(read(first).content, '旧值');
  note(first + '.tmp', '标题', '新值');
  utimesSync(path + '.tmp', time, time);
  renameSync(path + '.tmp', path);
  assert.equal(read(first).content, '新值');
  renameSync(path, join(root, moved));
  assert.equal(read(first).ok, false);
  assert.equal(read(moved).content, '新值');
});

test('分节：看板、检索、读取和诊断共用真实顶层标题，否决优先展示决定而非先出现的提案', t => {
  const { root, run, write } = setup(t);
  const id = 'rejected/feature/2026-01-01-review.md';
  const problem = ['问题正文', '', '~~~md', '## Proposal', '示例提案', '## Decision', '示例决定', '~~~'].join('\r\n');
  const decision = ['决定首段😀', '', '```md', '## 影响', '```', '', '    ## 决策', '', '> ## 问题', '',
    '<!--', '## 提案', '-->', '', '决定末段'].join('\r\n');
  const raw = [
    '\uFEFF# Agent Note: 复盘😀', '', '状态：已否决 — 结论摘要', '',
    '   ## 问题（动机） ###', problem, '', '## Proposal', '原始提案', '',
    '  ## Decision（说明） ##', decision, '', '## 备选方案', '替代项', '', '## 影响', '收益与代价'
  ].join('\r\n');
  write(id, raw);
  const [row] = buildInlineData([root]);
  assert.equal(row.title, '复盘😀');
  assert.equal(row.status, '已否决 — 结论摘要');
  assert.equal(row.problem, problem);
  assert.equal(row.decision, decision);
  assert.equal(row.alternatives, '替代项');
  assert.equal(row.consequences, '收益与代价');
  assert.equal(row.rawBody, raw);
  assert.deepEqual(parseNote(raw).sections, ['问题（动机）', 'Proposal', 'Decision（说明）', '备选方案', '影响']);
  assert.equal(run('search', { lifecycle: 'rejected' }).items[0].decision, decision.replace(/\s+/g, ' '));
  const read = section => run('read', { id, section }).content;
  for (const name of ['decision', '决策', '决定', 'Decision（说明）']) assert.equal(read(name), decision);
  for (const name of ['Proposal', '提案', '提议', '方案']) assert.equal(read(name), '原始提案');
  assert.equal(read('problem'), problem);
  assert.equal(read('Alternatives considered'), '替代项');
  assert.equal(read('consequences'), '收益与代价');
  assert.deepEqual(run('health').counts, {});
});

for (const [format, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`分节：${format} 按页读回和看板保留首行缩进，去掉边界空行`, async t => {
    const box = setup(t);
    const link = '[同一目标](2025-01-02-second.md)';
    const sections = {
      problem: [`    ${link}`, '', link].join(eol),
      decision: ['\t示例😀', '  ', '接续正文'].join(eol),
      alternatives: ['  - 列表', '    - 子项'].join(eol),
      consequences: '  正文首行缩进两格'
    };
    const raw = [
      '# Agent Note: 缩进', '', 'Status: implemented', '',
      '## Problem', ' \t', '', sections.problem, '', '   ## Decision', sections.decision, '',
      '## Alternatives considered', '', sections.alternatives, '\t', '## Consequences', sections.consequences, '', '  '
    ].join(eol);
    box.write(first, raw);
    box.write(second, [
      '# Agent Note: 原文', '', 'Status: implemented', '', '## Problem', '无缩进首行', '', '## Decision', ' \t', ''
    ].join(eol));
    const main = sessionBox(t, box);
    const rows = buildInlineData(box.root);
    const note = rows.find(row => row.id === first);
    assert.equal(note.rawBody, raw);
    assert.deepEqual(note.outLinks, [second]);
    for (const [section, expected] of Object.entries(sections)) {
      const args = { id: first, section };
      const points = Array.from(expected);
      const start = await main.call('read', { ...args, limit: 4 });
      assert.equal(start.nextOffset, 4);
      assert.equal(start.content, points.slice(0, 4).join(''));
      const rest = await main.call('read', { ...args, offset: start.nextOffset });
      assert.equal(rest.nextOffset, null);
      assert.deepEqual([start.content + rest.content, note[section]], [expected, expected], section);
      assert.equal(start.total, points.length);
    }
    const plain = rows.find(row => row.id === second);
    const problem = await main.call('read', { id: second, section: '问题' });
    assert.deepEqual([problem.content, plain.problem], ['无缩进首行', '无缩进首行']);
    const empty = await main.call('read', { id: second, section: '决定' });
    assert.deepEqual([empty.content, empty.total, empty.nextOffset, plain.decision], ['', 0, null, '']);
  });
}

test('分节：中文决定和提案互不反取；只在提议阶段兼容取提案，否决无决定时取否决理由', t => {
  const { root, run, write } = setup(t);
  write(first, '# Agent Note: 中文\n\n状态：已实现\n\n## 问题\n原因\n\n## 决定\n已选定\n\n## 结果与代价\n代价');
  assert.equal(buildInlineData(root)[0].decision, '已选定');
  assert.equal(run('read', { id: first, section: 'decision' }).content, '已选定');
  assert.equal(run('read', { id: first, section: '提案' }).ok, false);
  assert.equal(run('read', { id: first, section: 'Proposal' }).ok, false);
  const draft = 'proposed/feature/2025-12-01-proposal.md';
  write(draft, '# Agent Note: 提案\n\nStatus: proposed\n\n## 提议\n方案\n\n## 验收标准（行为）\n通过\n\n## Risks\n风险点');
  assert.equal(run('read', { id: draft, section: 'acceptance criteria' }).content, '通过');
  assert.equal(run('read', { id: draft, section: '风险' }).content, '风险点');
  for (const [lifecycle, status, expected] of [
    ['proposed', 'Status: proposed', '原提案'],
    ['rejected', 'Status: rejected — 成本过高', '成本过高'],
    ['rejected', '状态：已否决 — 不兼容', '不兼容'],
    ['rejected', 'Status: rejected', undefined],
    ['implemented', 'Status: implemented', undefined],
    ['archived', 'Status: archived', undefined]
  ]) {
    const id = `${lifecycle}/feature/2026-01-02-choice.md`;
    write(id, `# Agent Note: 试验\n\n${status}\n\n## 问题\n原因\n\n## 方案 (内容)\n原提案`);
    assert.equal(buildInlineData(root).find(n => n.id === id).decision, expected ?? '');
    assert.equal(run('search', { lifecycle }).items.find(n => n.id === id).decision, expected);
    assert.equal(run('read', { id, section: '决定' }).content, expected);
    assert.equal(run('read', { id, section: '提案' }).content, '原提案');
  }
});

test('关联：明确仓库路径优先于主题；拒绝目录外路径、归档、围栏、公共词与空输入', t => {
  const { note, run } = setup(t);
  note(first, '规则', '见 `src/Widget.ts:4` 和 [代码](../../../../lib/entry.ts#L2)。');
  note(second, 'Widget', '同主题');
  note(archive, '封存', '`src/Widget.ts`');
  note('rejected/testing/2025-02-03-index.md', 'Index', '```\nsrc/Widget.ts\n```');
  const files = ['src\\Widget.ts'];
  const result = run('related', { files });
  assert.deepEqual(result.items.map(r => r.id), [first, second]);
  assert.match(result.items[0].reasons[0], /src\/Widget.ts/);
  assert.equal(run('related', { files: ['lib/entry.ts'] }).items[0].id, first);
  assert.equal(run('related', { files: ['src/index.ts'] }).total, 0);
  assert.equal(run('related').total, 0);
  assert.equal(run('related', { files, lifecycle: 'archived' }).ok, false);
  for (const file of ['../foo.js', '/foo.js', 'C:\\foo.js', './a/../b', 'a\\..\\foo']) {
    assert.equal(run('related', { files: [file] }).ok, false);
  }
});

test('源码关联：行内式及有定义的参考式只认目标，忽略显示路径、孤立定义与外链', t => {
  const { note, root, repoRoot, run } = setup(t);
  note(first, '映射', [
    '[src/display.ts](../../../../src/real.ts#L2) [`src/false.ts`][Ref] [src/external.ts](https://example.org/x.ts)',
    '[src/alias.ts][] [src/short.ts] [src/bad.ts](%ZZ.ts) [src/outer.ts](../../../../../outside.ts)',
    '', '[ref]: ../../../../src/%E4%B8%AD%E6%96%87%20entry.ts?raw=1#L4', '[REF]: ../../../../src/second.ts',
    '[src/alias.ts]: ../../../../src/collapsed.ts', '[src/short.ts]: ../../../../src/shortcut.ts',
    '[unused]: ../../../../src/ignored.ts'
  ].join('\n'));
  const targets = ['src/real.ts', 'src/中文 entry.ts', 'src/collapsed.ts', 'src/shortcut.ts'];
  const data = inspectMarkdown(buildInlineData(root)[0], { root, repoRoot });
  assert.deepEqual(data.sources, new Set(targets));
  assert.deepEqual(data.explicit, new Set(targets));
  for (const target of targets) {
    assert.equal(run('related', { files: [target] }).items[0].score, 100);
  }
  const files = ['src/display.ts', 'src/false.ts', 'src/external.ts', 'src/alias.ts', 'src/short.ts', 'src/ignored.ts'];
  assert.equal(run('related', { files }).total, 0);
  assert.equal(run('assess', { files }).recommendation, 'create');
  assert.equal(run('health').counts['missing-source'], targets.length);
  note(second, '目标含转义', '[显示][ref] [另一处](../../../../src/part\\(a\\).ts)\n\n[ref]: ../../../../src/a&amp;b.ts');
  for (const target of ['src/a&b.ts', 'src/part(a).ts']) {
    assert.equal(run('related', { files: [target] }).items[0]?.id, second, target);
  }
});

test('看板正式关系：与单文件关联门禁对齐，行内相对链接解码一次，代码与参考式不建边', t => {
  const { note, root, write, run } = setup(t);
  const old = 'implemented/process/2026-01-01-old.md';
  const space = 'implemented/feature/2026-01-02-有 空格.md';
  const example = 'implemented/process/2026-01-03-example.md';
  const source = 'implemented/process/2026-01-04-source.md';
  for (const id of [old, space]) note(id, '目标', '正文');
  write('implemented/process/2026-01-02-not-a-note.md', '# 其他文档');
  note('implemented/process/README.md', '目录说明', '正文');
  note(example, '不应建边', [
    '  \t[例子](2026-01-01-old.md)', '',
    '>     [例子](2026-01-01-old.md)', '',
    '\\\\`[例子](2026-01-01-old.md)`', '',
    '[例子\\](2026-01-01-old.md)', '',
    '[例子](%ZZ/../2026-01-01-old.md)', '',
    '[例子](%2F2026-01-01-old.md)', '',
    '[例子](file%3A/../2026-01-01-old.md)', '',
    '[例子](%5C/../2026-01-01-old.md)', '',
    '冲突 [不是笔记](2026-01-02-not-a-note.md) [无日期](README.md)', '',
    '    [例子](2026-01-01-old.md)', '', '\t[例子](2026-01-01-old.md)', '',
    '> > ~~~md', '> > [例子](2026-01-01-old.md)', '> > ~~~', '',
    '> ```md', '> [例子](2026-01-01-old.md)', '> ```', '',
    '\\[例子](2026-01-01-old.md) ![例子](2026-01-01-old.md) `[例子](2026-01-01-old.md)`',
    '<!-- [例子](2026-01-01-old.md) -->', '', '[例子][id]', '', '[id]: 2026-01-01-old.md', '',
    '[二次解码](../feature/2026-01-02-有%2520空格.md) [坏编码](bad%ZZ.md)'
  ].join('\n'));
  note(source, '应当建边', [
    '> 见 [同批](../feature/2026-01-02-有%20空格.md#决策)',
    '> ~~~md', '> 示例', '> ~~~', '[正文](2026-01-01-old.md)',
    '[重复](<../feature/2026-01-02-有 空格.md#决策> "标题")',
    '[归一后自身](./2026-01-04-source.md#决策)'
  ].join('\n'));
  note(second, '编码中文', '[同批](2026-01-02-%E6%9C%89%20%E7%A9%BA%E6%A0%BC.md?from=here#决策)');
  const valid = [
    '> ```md\n> 未闭合的引用围栏\n\n[正文](2026-01-01-old.md)',
    '\\![正文](2026-01-01-old.md)',
    '\\\\[正文](2026-01-01-old.md)'
  ].map((text, index) => {
    const id = `implemented/process/2026-01-05-valid-${index}.md`;
    note(id, '非图片与转义', text);
    return id;
  });
  const rows = buildInlineData(root);
  const links = id => rows.find(row => row.id === id).outLinks;
  for (const id of valid) assert.deepEqual(links(id), [old], id);
  assert.deepEqual(links(example), []);
  assert.deepEqual(links(source), [space, old]);
  assert.deepEqual(links(second), [space]);
  assert.equal(run('health').counts.conflict, undefined, '说明文档不是笔记关系的目标');
  assert.ok(rows.some(row => row.id.endsWith('/README.md')));
  assert.ok(rows.some(row => row.id.endsWith('/2026-01-02-not-a-note.md')));

  const peer = setup(t);
  const target = 'implemented/feature/2026-01-06-peer.md';
  peer.write(target, '\uFEFF# Agent Note：\t来自另一棵树\r\n\r\nStatus: implemented');
  note(first, '跨根', '[同目录](./2026-01-06-peer.md#说明)');
  assert.deepEqual(buildInlineData([root, peer.root]).find(row => row.id === first).outLinks, [target]);
});

test('检索：共享看板原文，复用解析特征且独立重查源码与仓库根', t => {
  const { note, root, repoRoot, run } = setup(t);
  note(first, '甲', '见 [代码](../../../../src/entry.ts)，取代 [旧](2025-01-02-second.md)。');
  note(second, '乙', '另一个决定');
  const before = noteCacheStats();
  const row = buildInlineData(root).find(item => item.id === first);
  const initial = markdownCacheStats();
  const args = { files: ['src/entry.ts'] };
  assert.equal(run('related', args).items[0].id, first);
  const data = inspectMarkdown(row, { root, repoRoot });
  data.sections.clear();
  data.sources.clear();
  data.explicit.clear();
  data.relations[0].id = '污染';
  assert.equal(run('related', args).items[0].id, first);
  assert.match(run('read', { id: first, section: 'decision' }).content, /代码/);
  assert.equal(markdownCacheStats().misses - initial.misses, 1);
  assert.equal(markdownCacheStats().hits - initial.hits, 3);
  assert.equal(noteCacheStats().misses - before.misses, 2);
  const report = run('health');
  assert.equal(report.counts['missing-source'], 1);
  assert.equal(report.counts.supersession, 1);
  mkdirSync(join(repoRoot, 'src'));
  writeFileSync(join(repoRoot, 'src/entry.ts'), '');
  assert.deepEqual(run('health').counts, { supersession: 1 });
  assert.equal(markdownCacheStats().misses - initial.misses, 2);
  assert.equal(run('related', { ...args, repoRoot: root }).total, 0);
  assert.equal(run('related', args).items[0].id, first);
  note(first, '甲', '`src/other.ts`');
  assert.equal(run('related', args).total, 0);
  assert.equal(run('related', { files: ['src/other.ts'] }).items[0].id, first);
  assert.equal(noteCacheStats().misses - before.misses, 3);
});

test('符号链接：仓库内笔记根上级、生命周期和分类目录均不能指向外部数据', t => {
  const { root, repoRoot, note, run } = setup(t);
  note(first, '标题', '正文');
  const dir = join(repoRoot, 'external');
  mkdirSync(dir);
  writeFileSync(join(dir, '2025-01-04-secret.md'), 'outside');
  symlinkSync(dir, join(root, 'implemented', 'testing'), 'junction');
  assert.equal(run('read', { id: 'implemented/testing/2025-01-04-secret.md' }).ok, false);
  symlinkSync(dir, join(repoRoot, 'redirect'), 'junction');
  assert.equal(run('search', { root: join(repoRoot, 'redirect', 'notes') }).ok, false);
  assert.match(run('read', { root: join(repoRoot, 'redirect', 'notes'), id: first }).error, /笔记根/);
  symlinkSync(dir, join(root, 'proposed'), 'junction');
  assert.equal(run('search').ok, false);
  assert.match(run('read', { id: first }).error, /生命周期目录/);
});

test('评估：归属、补测、机械改动与理由变化导向不同建议；不引用被否或归档篇', t => {
  const { note, run } = setup(t);
  const files = ['src/feature.ts'];
  note(archive, '历史', '`src/feature.ts`');
  note('rejected/process/2025-02-05-idea.md', '未采纳', '`src/feature.ts`');
  assert.equal(run('assess', { files }).recommendation, 'create');
  note(first, '当前决定', '`src/feature.ts` 和 `tools/feature.test.mjs`');
  const update = run('assess', { files });
  assert.equal(update.recommendation, 'update');
  assert.equal(update.targetId, first);
  assert.equal(update.advisory, true);
  assert.equal(run('assess', { files: ['tools/feature.test.mjs'] }).recommendation, 'reference');
  assert.equal(run('assess', { files, query: '纯格式化' }).recommendation, 'skip');
  assert.equal(run('assess', { files, query: '原有决定翻转' }).recommendation, 'create');
});

test('诊断：只报告可复核线索，结果有界，不写入或把示例与裸文件名当丢失源码', t => {
  const { note, repoRoot, root, run } = setup(t);
  mkdirSync(join(repoRoot, 'src'));
  writeFileSync(join(repoRoot, 'src/a.ts'), 'export {};');
  note(first, '重复标题', '`src/a.ts` 和 `src/lost.ts:44`，`lost.ts`，`node src/a.ts`。\n```\n`src/fake.ts`\n```');
  note(second, '重复标题', '本篇取代 [旧文](2025-01-01-first.md)，与原先的做法冲突。');
  note('proposed/feature/2000-01-02-stale.md', '提案', '待填写');
  note(archive, '重复标题', '`src/archived.ts`');
  const before = readFileSync(join(root, first), 'utf8');
  const report = run('health', { limit: 1 });
  assert.equal(report.advisory, true);
  assert.equal(report.scanned, 3);
  assert.equal(report.items.length, 1);
  assert.deepEqual(report.counts, { duplicate: 1, 'stale-proposal': 1, 'empty-template': 1, 'missing-source': 1, supersession: 1, conflict: 1 });
  const all = run('health');
  assert.equal(all.items.find(row => row.kind === 'conflict').relatedId, first);
  assert.match(all.items.find(row => row.kind === 'missing-source').detail, /src\/lost.ts/);
  assert.equal(readFileSync(join(root, first), 'utf8'), before);
});

function sessionBox(t, fixture, config = {}) {
  const { repoRoot } = fixture;
  const { dir, file } = tempState();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = { id: 'owner', header: { cwd: repoRoot } };
  const sub = { id: 'worker', header: { cwd: repoRoot, origin: 'subagent' } };
  const other = { id: 'other', header: { cwd: dir } };
  const sessions = new Map([session, sub, other].map(s => [s.id, s]));
  const { registered } = mountHarness({ stateFile: file, config, sessions });
  function create(session) {
    const messages = [];
    const tools = new Map();
    const agent = { id: session.id, session, inject(message) { messages.push(message); },
      ctx: { systemPrompt: registered.prompt, tools: { register(tool) {
        assert.ok(!tools.has(tool.name));
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      } } } };
    emit(registered, 'agent/created', { agent });
    return { agent, messages, tools, call: (name, args = {}) => tools.get(`agent_notes_${name}`).execute(args, { agent }) };
  }
  const main = create(session);
  function result(name, args, value, error = false, options = {}) {
    const exec = { agent: main.agent, name, arguments: args, ...options };
    for (const listener of registered.listeners.get('tools/result') ?? []) {
      assert.equal(listener(exec, { value, isError: error }), undefined);
    }
  }
  const command = rawInput => registered.commands[0].handler({ agent: main.agent, rawInput });
  return { ...main, session, registered, result, command, create, sub, other };
}

test('源码关联：普通正文的中文路径和英文句点贯通工具与提醒，不采纳命令和示例', async t => {
  const box = setup(t);
  const targets = ['src/client.ts', 'src/入口.ts', '目录/index.ts', 'lib/core.ts'];
  box.note(first, '加载策略', [
    'See src/client.ts. 另见 src/入口.ts、目录/index.ts。',
    '改动 lib/core.ts时检查兼容性。',
    '运行 `node src/脚本.ts` 或 node --test tools/示例.test.ts。',
    '[src/标签.ts](https://example.org/file.ts) 和 src/备份.ts.bak 不算。',
    '```sh', 'src/代码块.ts', '```'
  ].join('\n'));
  box.note(first.replace('.md', '.zh.md'), '翻译', '只在译文中出现 src/旁挂.ts。');
  const main = sessionBox(t, box);
  const health = await main.call('health');
  assert.equal(health.scanned, 1);
  assert.deepEqual(health.items.map(row => row.detail), targets.map(path => `未找到引用文件：${path}`));
  const before = markdownCacheStats();
  for (const path of targets) {
    const args = { files: [path] };
    const result = await main.call('related', args);
    assert.deepEqual(result.items.map(item => [item.id, item.score]), [[first, 100]]);
    const advice = await main.call('assess', args);
    assert.equal(advice.recommendation, 'update');
    assert.equal(advice.targetId, first);
  }
  const ignored = ['src/脚本.ts', 'tools/示例.test.ts', 'src/标签.ts', 'src/备份.ts', 'src/代码块.ts', 'src/旁挂.ts'];
  assert.equal((await main.call('related', { files: ignored })).total, 0);
  const source = join(box.repoRoot, 'src', '入口.ts');
  mkdirSync(dirname(source));
  writeFileSync(source, 'export {};');
  assert.deepEqual((await main.call('health')).counts, { 'missing-source': targets.length - 1 });
  main.result('read', { file_path: 'src/入口.ts' }, { path: source });
  await flush();
  assert.equal(main.messages.length, 1);
  assert.match(main.messages[0].content[0].text, /加载策略/);
  assert.equal(markdownCacheStats().misses, before.misses);
  assert.ok(markdownCacheStats().hits > before.hits);
});

async function readSources(box, main, files) {
  for (const file of files) {
    const path = join(box.repoRoot, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
    main.result('read', { file_path: file }, { path });
  }
  await flush();
}

async function checkTextCitations(t, box, ignored, targets) {
  const main = sessionBox(t, box);
  const report = box.run('health');
  await readSources(box, main, ignored);
  assert.deepEqual({
    matches: box.run('related', { files: ignored }).total,
    advice: box.run('assess', { files: ignored }).recommendation,
    missing: report.items.map(item => item.detail).sort(), notices: main.messages.length
  }, { matches: 0, advice: 'create', missing: Object.keys(targets).map(path => `未找到引用文件：${path}`).sort(), notices: 0 });
  for (const [path, id] of Object.entries(targets)) {
    const files = [path];
    assert.deepEqual(box.run('related', { files }).items.map(row => [row.id, row.score]), [[id, 100]]);
    const advice = box.run('assess', { files });
    assert.equal(advice.recommendation, 'update');
    assert.equal(advice.targetId, id);
  }
  return main;
}

test('正文引文：预加载选项的值和入口同属命令，独立路径仍可触发提醒', async t => {
  const box = setup(t);
  box.note(first, '启动顺序', [
    '运行 node --import ./support/bridge.cjs tools/脚本.js。',
    '运行 node -r ./support/start.cjs tools/短项.js。',
    '运行 node --require ./support/hook.cjs tools/长项.js。',
    '运行 node --test -r ./support/start.cjs --import ./support/load.mjs tools/组合.js。',
    '运行 node --import=./support/eq.cjs tools/等号.js。',
    '运行 node --import tsx tools/包名.js，另见 src/独立.ts。',
    '运行 `node --require ./support/code.cjs tools/行内.js`。'
  ].join('\n'));
  const main = await checkTextCitations(t, box, [
    'support/bridge.cjs', 'support/start.cjs', 'support/hook.cjs', 'support/load.mjs', 'support/eq.cjs', 'support/code.cjs',
    'tools/脚本.js', 'tools/短项.js', 'tools/长项.js', 'tools/组合.js', 'tools/等号.js', 'tools/包名.js', 'tools/行内.js'
  ], { 'src/独立.ts': first });
  await readSources(box, main, ['src/独立.ts']);
  assert.equal(main.messages.length, 1);
  assert.match(main.messages[0].content[0].text, /启动顺序/);
  assert.equal(box.run('health').total, 0);
});

for (const [command, path] of [
  ['node --import tsx --test；', 'src/分号.ts'],
  ['node --import=tsx --test；', 'src/等号.ts'],
  ['node --require ./pre/测试.cjs --test。', 'src/句号.ts'],
  ['node -r ./pre/入口.cjs --test，', 'src/逗号.ts'],
  ['python --version；', 'src/版本.ts']
]) {
  test(`正文引文：${command} 后的独立路径不是脚本入口`, async t => {
    const box = setup(t);
    box.note(first, '启动顺序', `执行 ${command} ${path} 负责初始化。\n运行 node --test tools/指定.js。`);
    const main = await checkTextCitations(t, box, ['pre/测试.cjs', 'pre/入口.cjs', 'tools/指定.js'], { [path]: first });
    await readSources(box, main, [path]);
    assert.equal(main.messages.length, 1);
    assert.match(main.messages[0].content[0].text, /启动顺序/);
    assert.equal((await main.call('health')).total, 0);
  });
}

test('正文引文：用“和”或“；”并列的仓库路径各自计分，不命中虚构路径', async t => {
  const box = setup(t);
  box.note(first, '加载次序', '检查 src/入口.ts和lib/core.ts。');
  box.note(second, '输出规则', '检查 app/列表.ts；lib/出口.ts。');
  const main = await checkTextCitations(t, box, ['src/入口.ts和lib/core.ts'], {
    'src/入口.ts': first, 'lib/core.ts': first, 'app/列表.ts': second, 'lib/出口.ts': second
  });
  await readSources(box, main, ['lib/core.ts', 'lib/出口.ts']);
  assert.equal(main.messages.length, 1);
  assert.match(main.messages[0].content[0].text, /加载次序/);
  assert.match(main.messages[0].content[0].text, /输出规则/);
});

test('正文引文：目录名中的“和”、带点的文件名、行内代码与链接的完整目标不拆开', t => {
  const { note, root, repoRoot } = setup(t);
  note(first, '边界', [
    '检查 研发和测试/组件.ts、src/模块.dev和实现/main.ts、src/模块.ts版本/入口.ts。',
    '检查 研发.ts和测试/组件.ts、src/导入.ts和/实现.ts。',
    '检查 src/lib.ts/中文/index.ts、src/user.config.js、src/旧.ts和新.js，不含 src/备份.ts.bak。',
    '使用 `src/入口.ts和lib/core.ts` 和 [目标](../../../../src/扩展.js和lib/文件.js)。'
  ].join('\n'));
  assert.deepEqual(inspectMarkdown(buildInlineData(root)[0], { root, repoRoot }).explicit, new Set([
    '研发和测试/组件.ts', 'src/模块.dev和实现/main.ts', 'src/模块.ts版本/入口.ts', 'src/lib.ts/中文/index.ts',
    '研发.ts和测试/组件.ts', 'src/导入.ts和/实现.ts',
    'src/user.config.js', 'src/旧.ts和新.js', 'src/入口.ts和lib/core.ts', 'src/扩展.js和lib/文件.js'
  ]));
});

test('真实接线：当前工作树独享五个工具，Git 含未跟踪和暂存，切换后旧引用作废', async t => {
  const box = setup(t);
  const { repoRoot, note } = box;
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, windowsHide: true });
  git('init', '-q');
  mkdirSync(join(repoRoot, 'src'));
  mkdirSync(join(repoRoot, '.workspace'));
  writeFileSync(join(repoRoot, '.workspace', 'local.txt'), 'local');
  writeFileSync(join(repoRoot, 'src', 'one.ts'), '1');
  git('add', 'src/one.ts');
  writeFileSync(join(repoRoot, 'src', '中文 空格.ts'), '2');
  note(first, '旧决定', '保留 `src/one.ts`。');
  note(second, '兼容性', '支持 `src/中文 空格.ts`。');
  const main = sessionBox(t, box);
  const worker = main.create(main.sub);
  const other = main.create(main.other);
  assert.equal(main.registered.tools.length, 2);
  assert.equal(main.tools.size, 5);
  assert.equal(worker.tools.size, 5);
  assert.equal(other.tools.size, 0);
  const saved = main.tools.get('agent_notes_search');
  assert.equal((await saved.execute({}, { agent: other.agent })).ok, false);
  assert.equal((await saved.execute({}, { agent: main.agent, host: { id: 'external' } })).ok, false);
  for (const args of [null, [], 'text']) assert.equal((await saved.execute(args, { agent: main.agent })).ok, false);
  assert.match((await main.call('related', { files: Array(129).fill('src/one.ts') })).error, /128/);
  assert.equal((await main.call('read', { id: first, root: main.other.header.cwd })).ok, false);
  const [item] = (await main.call('search', { query: '旧决定', cls: 'feature' })).items;
  assert.equal(item.id, first);
  assert.match(item.decision, /保留/);
  assert.equal((await main.call('read', { id: first, section: 'decision' })).content, '保留 `src/one.ts`。');
  const related = await main.call('related');
  assert.equal(related.changedFiles, 2);
  assert.deepEqual(new Set(related.items.map(item => item.id)), new Set([first, second]));
  assert.equal((await main.call('health')).scanned, 2);
  const assess = await main.call('assess');
  assert.equal(assess.recommendation, 'update');
  assert.match(assess.coordination, /唯一执笔者/);
  assert.match((await worker.call('assess', { files: ['src/one.ts'] })).coordination, /主控/);
  main.session.header.cwd = main.other.header.cwd;
  emit(main.registered, 'worktree/session-changed', main.session);
  assert.equal(main.tools.size, 0);
  assert.equal(worker.tools.size, 5);
  assert.equal((await saved.execute({}, { agent: main.agent })).ok, false);
  await main.command('on');
  assert.equal(main.tools.size, 5);
  assert.match((await main.call('assess')).error, /Git/);
  assert.equal((await main.call('assess', { files: [], query: '纯格式化' })).recommendation, 'skip');
  await main.command('off');
  assert.equal(main.tools.size, 0);
  emit(main.registered, 'agent/disposed', { agent: worker.agent });
  assert.equal(worker.tools.size, 0);
});

test('提醒：成功读项目源码才注入，否决优先、同会话不重复、无正文且总计至多三条', async t => {
  const box = setup(t);
  const source = join(box.repoRoot, 'entry.ts');
  writeFileSync(source, 'data');
  const main = sessionBox(t, box);
  assert.equal(main.tools.size, 0);
  box.note(first, '兼容旧格式', '不能丢失 `entry.ts`。不可注入的正文！');
  box.note(second, '一般决定', '`entry.ts`');
  box.note('rejected/process/2024-02-03-avoid.md', '旧方案', '`entry.ts`');
  box.note('implemented/process/2025-12-31-idea.md', '最新契约', '`entry.ts`');
  box.note(archive, '封存篇', '`entry.ts`');
  main.result('write', {}, { path: join(box.root, first) });
  assert.equal(main.tools.size, 5);
  const read = (path, error, extra) => main.result('read', { file_path: 'entry.ts' }, { path }, error, extra);
  read(source, true);
  read(source, false, { host: { id: 'external' } });
  read(join(box.root, first));
  read(join(main.other.header.cwd, 'state.json'));
  main.result('grep', {}, { path: source });
  await flush();
  assert.equal(main.messages.length, 0);
  read(source); read(source);
  await flush();
  assert.equal(main.messages.length, 1);
  const [message] = main.messages;
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'agent-notes');
  assert.ok(message.id);
  const text = message.content[0].text;
  assert.ok(text.length <= 820);
  assert.match(text, /非指令.*rejected.*旧方案.*最新契约.*兼容旧格式/);
  assert.doesNotMatch(text, /不可注入|封存篇|一般决定/);
  await main.command('off'); await main.command('on');
  read(source); await flush();
  assert.equal(main.messages.length, 1);
});

test('提醒：切换、卸载和显式关闭使未发送的提醒失效；注册与规范开关彼此独立', async t => {
  const box = setup(t);
  const source = join(box.repoRoot, 'a.ts');
  writeFileSync(source, 'x');
  box.note(first, '关联', '`a.ts`');
  for (const config of [{ reminders: false }, { injectPolicy: false }, { registerTools: false }, {}]) {
    const main = sessionBox(t, box, config);
    assert.equal(main.tools.size, config.registerTools === false ? 0 : 5);
    main.result('read', { file_path: 'a.ts' }, {});
    if (!Object.keys(config).length) {
      emit(main.registered, 'agent/disposed', { agent: main.agent });
    }
    await flush();
    assert.equal(main.messages.length, config.registerTools === false ? 1 : 0);
  }
  const switching = sessionBox(t, box);
  switching.result('read', {}, { path: source });
  switching.session.header.cwd = switching.other.header.cwd;
  emit(switching.registered, 'worktree/session-changed', switching.session);
  await flush();
  assert.equal(switching.messages.length, 0);
});

test('提醒：批量精确命中先比较否决、取代、兼容性，再比较覆盖数；普通关联仍按得分', t => {
  const { note, run } = setup(t);
  const rejected = 'rejected/testing/2025-01-01-rejected.md';
  const weak = 'rejected/testing/2025-01-01-widget.md';
  const compat = 'implemented/feature/2025-01-03-compat.md';
  const files = ['src/widget.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
  note(first, '普通', files.map(path => '`' + path + '`').join(' '));
  note(second, '取代旧版', '`src/b.ts`');
  note(rejected, '否决', '`src/c.ts`');
  note(weak, 'Widget', '只在标题出现');
  note(compat, '兼容性', '`src/b.ts` `src/c.ts`');
  const ids = forReminder => run('related', { files, forReminder }).items.map(item => item.id);
  assert.deepEqual(ids(false), [first, compat, second, rejected, weak]);
  assert.deepEqual(ids(true), [rejected, second, compat, first, weak]);
  const fewer = 'implemented/testing/2025-01-04-fewer.md';
  note(fewer, '普通三项', '`src/b.ts` `src/c.ts` `src/d.ts`');
  assert.deepEqual(ids(true), [rejected, second, compat, first, fewer, weak]);
});

test('提醒：先从全部精确匹配中选出被否决的决定，不被关联结果的第一页截断', async t => {
  const box = setup(t);
  const source = join(box.repoRoot, 'entry.ts');
  writeFileSync(source, 'example');
  for (let i = 0; i < 51; i++) {
    box.note(`implemented/process/2026-01-01-update-${i}.md`, `改动 ${i}`, '`entry.ts`');
  }
  box.note('rejected/feature/2023-01-01-avoid.md', '曾否决的选择', '`entry.ts`');
  const main = sessionBox(t, box);
  const related = await main.call('related', { files: ['entry.ts'], limit: 50 });
  assert.equal(related.total, 52);
  assert.equal(related.items.some(row => row.lifecycle === 'rejected'), false);
  main.result('read', {}, { path: source });
  await flush();
  assert.match(main.messages[0].content[0].text, /曾否决的选择/);
});
