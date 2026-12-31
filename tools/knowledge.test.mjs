import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { queryNotes } from '../lib/knowledge.js';
import { buildInlineData, noteCacheStats } from '../lib/board.js';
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
  function note(id, title, text) {
    const path = join(root, id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, [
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
  return { root, repoRoot, note, run };
}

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
  symlinkSync(dir, join(root, 'proposed'), 'junction');
  assert.equal(run('search').ok, false);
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
