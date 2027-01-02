/**
 * 集成验证：用**真实 Cordis 上下文**挂载本插件，验证宿主契约真的被满足。
 *
 * 与 plugin.test.mjs 的分工：那边测纯函数与外部脚本，这边测「挂到 DSH 上会怎样」。
 * 会真注册 provider、真注册工具、真注册命令、真读写状态文件。
 *
 * 宿主服务用最小真实现（不是 mock 掉行为，而是实现同样的契约）：
 *   skills.registerProvider / tools.register / commands.register / systemPrompt.section
 * 这样能验证：注册参数形状对不对、能力缺失时是否优雅降级、
 * 开关关闭时规范段是否真的不挂。
 *
 * 用真实 DSH 的 cordis 包（profile 里可解析），确保是同一套调度。
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { noteCacheStats } from '../lib/board.js';

/* 挂载外壳与 config.test.mjs 共用同一份实现（tools/harness.mjs）：
   外壳不是被测对象，两处各写一份会让它成为不一致的来源。 */
import { mountHarness as mount, tempState, emit } from './harness.mjs';

test('集成：真 Cordis 上下文挂载后，技能 provider 可列出并读取', async () => {
  const { dir, file } = tempState();
  try {
    const { registered, mode } = mount({ stateFile: file });
    console.log(`    （宿主模式: ${mode}${mode === 'harness' ? ' — 未找到真 Cordis，使用同契约承接器' : ' — 使用 DSH 自带的真实 Cordis'}）`);
    assert.equal(registered.providers.length, 1, '必须注册一个技能 provider');

    const provider = registered.providers[0];
    assert.equal(provider.name, 'agent-notes');
    const listed = await provider.list();
    assert.equal(listed.candidates.length, 1, '应列出 agent-notes 技能');
    assert.equal(listed.candidates[0].name, 'agent-notes');
    assert.equal(listed.candidates[0].source, 'bundled');

    const definition = await provider.get(listed.candidates[0]);
    assert.ok(definition.content.length > 500, '技能正文应有实质内容');
    assert.equal(definition.content.startsWith('---'), false, '正文必须剥掉 frontmatter');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：工具与命令真注册，且形状符合宿主契约', () => {
  const { dir, file } = tempState();
  try {
    const { registered } = mount({ stateFile: file });

    const names = registered.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['agent_notes_gate', 'agent_notes_status'], '应注册两个工具');
    for (const tool of registered.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 10, `${tool.name} 应有可读描述`);
      assert.equal(typeof tool.parameters, 'object');
      assert.equal(tool.parameters.type, 'object', `${tool.name} 参数应为 object schema`);
      assert.equal(typeof tool.output?.schema, 'object', `${tool.name} 应声明输出 schema`);
      assert.equal(typeof tool.output?.render, 'function', `${tool.name} 应提供 render`);
      assert.equal(typeof tool.execute, 'function');
    }

    assert.equal(registered.commands.length, 1, '应注册一个命令');
    const command = registered.commands[0];
    assert.equal(command.name, 'agent-notes', '命令名不得带前导斜杠');
    assert.equal(typeof command.description, 'string');
    assert.equal(typeof command.handler, 'function');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：/agent-notes 命令真驱动开关并落盘', async () => {
  const { dir, file } = tempState();
  try {
    const agent = { id: 'sess-int-1' };
    const sessions = new Map([[agent.id, { header: { cwd: dir } }]]);
    const { registered } = mount({ stateFile: file, sessions });
    const command = registered.commands[0];

    // 初始应跟随兜底（开）。
    const initial = await command.handler({ agent, rawInput: '', signal: new AbortController().signal });
    assert.equal(initial.kind, 'success');
    assert.match(initial.text, /决策笔记: 开/);

    // 关掉本会话。
    const off = await command.handler({ agent, rawInput: 'off', signal: new AbortController().signal });
    assert.equal(off.kind, 'success');
    assert.match(off.text, /已设「关」/);

    // 真读状态文件确认落盘（不是只看返回值）。
    const state = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(state.sessions['sess-int-1'], false, '会话覆盖必须真写盘');

    // 状态回显应反映关闭。
    const after = await command.handler({ agent, rawInput: 'status', signal: new AbortController().signal });
    assert.match(after.text, /决策笔记: 关/);
    assert.match(after.text, /本会话  : 关/);

    // 全局切换。
    const globalOff = await command.handler({ agent, rawInput: 'on --global', signal: new AbortController().signal });
    assert.match(globalOff.text, /全局默认/);
    const globalState = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(globalState.global, true, '全局默认必须真写盘');

    // reset 清覆盖。
    const reset = await command.handler({ agent, rawInput: 'reset', signal: new AbortController().signal });
    assert.match(reset.text, /清除/);
    const afterReset = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal('sess-int-1' in afterReset.sessions, false, 'reset 必须真写盘');

    // 未知参数必须报错，不得静默成功。
    const bad = await command.handler({ agent, rawInput: 'nonsense', signal: new AbortController().signal });
    assert.equal(bad.kind, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：/agent-notes gate 真跑门禁，坏笔记必须让命令失败', async () => {
  const { dir, file } = tempState();
  try {
    const agent = { id: 'sess-gate' };
    const cwd = join(dir, 'src');
    mkdirSync(cwd);
    const sessions = new Map([[agent.id, { header: { cwd } }]]);
    const { registered } = mount({ stateFile: file, sessions });
    const command = registered.commands[0];

    // 先建一棵坏树：非法分类目录。
    const badDir = join(dir, '.agents', 'notes', 'implemented', 'refactor');
    mkdirSync(badDir, { recursive: true });
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(badDir, '2026-01-01-bad.md'),
      '# Agent Note: x\n\nStatus: implemented\n\n## Problem\np\n\n## Decision\nd\n\n## Alternatives considered\n- a\n\n## Consequences\n- c\n',
      'utf8');

    const result = await command.handler({ agent, rawInput: 'gate tree', signal: new AbortController().signal });
    assert.equal(result.kind, 'error', '门禁失败时命令必须返回 error');
    assert.match(result.text, /FAIL|exit=1/, '必须暴露失败与退出码');
    assert.match(result.text, /refactor/, '必须暴露具体诊断');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：能力缺失时优雅降级，不崩', async () => {
  const { dir, file } = tempState();
  try {
    // 不给 tools / commands / systemPrompt。
    const { registered } = mount({ stateFile: file, withTools: false, withCommands: false, withPrompt: false });
    // 唯一必需的 skills 仍在，插件应正常挂载。
    assert.equal(registered.providers.length, 1, '缺可选能力时技能仍须注册');
    assert.equal(registered.tools.length, 0);
    assert.equal(registered.commands.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：不配置 enabled 时默认**开启**，新会话挂上规范段', () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    // 关键：状态文件里连 global 字段都没有 —— 这正是「装上插件、什么都没设」
    // 的真实形态。2026-11-12 起默认**开**（Owner 要求默认提供笔记技能，
    // 且输入区的开关按钮已删除）。
    writeFileSync(file, JSON.stringify({ version: 1, sessions: {} }), 'utf8');

    // 不传 enabled，走 apply 的默认值。
    const { registered } = mount({ stateFile: file, config: {} });
    emit(registered, 'agent/created', { agent: { id: 'sess-default', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 1, '不配置时必须默认开启，要注入规范段');
    assert.match(registered.sections[0].text, /非平凡/, '注入的必须是真规范段');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：显式 enabled:false 时仍然关闭（默认开的唯一逃生口）', () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, sessions: {} }), 'utf8');
    const { registered } = mount({ stateFile: file, config: { enabled: false } });
    emit(registered, 'agent/created', { agent: { id: 'sess-off-explicit', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 0, '显式关掉时必须不挂 —— 否则没有逃生口');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：显式配 enabled:true 时才默认打开（保留逃生口）', () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, sessions: {} }), 'utf8');

    const { registered } = mount({ stateFile: file, config: { enabled: true } });
    emit(registered, 'agent/created', { agent: { id: 'sess-on', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 1, '显式 enabled:true 时应注入');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：开关关闭时规范段不挂（新会话也不挂）', () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, global: false, sessions: {} }), 'utf8');

    const { registered } = mount({ stateFile: file });
    // 关键：即使新会话上线，也必须在关闭状态下不挂规范段。
    emit(registered, 'agent/created', { agent: { id: 'sess-off', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 0, '全局默认关时新会话也不得挂规范段');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：开关打开时新会话真挂上规范段，且含关键判据', () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, global: true, sessions: {} }), 'utf8');

    const { registered } = mount({ stateFile: file });
    assert.equal(registered.sections.length, 0, '还没有会话时不应有 section');

    emit(registered, 'agent/created', { agent: { id: 'sess-on', ctx: { systemPrompt: ctxPrompt(registered) } } });

    assert.equal(registered.sections.length, 1, '新会话上线时应挂规范段');
    const section = registered.sections[0];
    assert.equal(typeof section.text, 'string');
    assert.match(section.text, /非平凡/, '规范段必须含判定闸门');
    assert.match(section.text, /agent_notes_gate/, '规范段必须指向真门禁工具');
    assert.match(section.name, /agent-notes:policy/, 'section 名应带插件前缀，避免撞名');

    // 会话销毁必须卸载，不留悬挂 section。
    emit(registered, 'agent/disposed', { agent: { id: 'sess-on', ctx: {} } });
    assert.equal(registered.sections.length, 0, '会话销毁后必须卸载 section');
    assert.equal(registered.sectionsDisposed, 1, '卸载必须真的走 disposer');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('集成：会话级覆盖优先于全局，且能反向切换', async () => {
  const { dir, file } = tempState();
  try {
    mkdirSync(dir, { recursive: true });
    // 全局开，但本会话预置为关。
    writeFileSync(file, JSON.stringify({ version: 1, global: true, sessions: { 'sess-override': false } }), 'utf8');

    const { registered } = mount({ stateFile: file });

    // 会话 A（跟随全局）应挂上。
    emit(registered, 'agent/created', { agent: { id: 'sess-follow', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 1, '跟随全局的会话应挂');

    // 会话 B（显式关闭）不应挂。
    emit(registered, 'agent/created', { agent: { id: 'sess-override', ctx: { systemPrompt: ctxPrompt(registered) } } });
    assert.equal(registered.sections.length, 1, '显式关闭的会话不该挂 — 覆盖必须生效');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 造一个能承接 section 注册的会话作用域 systemPrompt，并登记到共享表。
 *
 * @param {any} registered 共享登记表。
 * @returns {any} 会话级 systemPrompt 服务。
 */
function ctxPrompt(registered) {
  return {
    section(section) {
      registered.sections.push(section);
      return () => {
        registered.sectionsDisposed += 1;
        const index = registered.sections.indexOf(section);
        if (index >= 0) registered.sections.splice(index, 1);
      };
    },
    getSectionOrder() {
      return 0;
    }
  };
}

test('集成：只在永久删除时批量清理覆盖，保留其他会话、全局和版本', async t => {
  const { dir, file } = tempState();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { registered } = mount({ stateFile: file });
  const change = (id, rawInput) => registered.commands[0].handler({ rawInput, agent: { id } });
  await change('gone', 'off');
  await change('other', 'on');
  await change('dormant', 'off');
  await change('dormant', 'on --global');
  emit(registered, 'agent/created', { agent: { id: 'other' } });
  const readState = () => JSON.parse(readFileSync(file, 'utf8'));
  const initial = readState();
  assert.ok(initial.pluginVersion);
  emit(registered, 'agent/disposed', { agent: { id: 'other' } });
  emit(registered, 'workspace/session-archived', { sessionIds: ['gone', 'other'] });
  assert.deepEqual(readState(), initial);
  emit(registered, 'workspace/session-deleted', { sessionIds: ['gone', 'other', 'absent', 'gone'] });
  assert.deepEqual(readState(), { ...initial, sessions: { dormant: false } });
});

test('自动模式：首篇、工作树切换、全局和会话覆盖实时更新且不重复挂载', async t => {
  const { dir, file } = tempState();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let cwd = join(dir, 'empty');
  const other = join(dir, 'plain');
  for (const repo of [cwd, other]) mkdirSync(repo);
  const session = { id: 'live', header: { cwd } };
  const { registered } = mount({ stateFile: file, config: {}, workingDirectory: { get: () => cwd },
    sessions: new Map([[session.id, session]]) });
  const agent = { id: session.id, ctx: { systemPrompt: ctxPrompt(registered) } };
  const command = rawInput => registered.commands[0].handler({ rawInput, agent });
  const status = () => registered.tools.find(t => t.name === 'agent_notes_status').execute({}, { agent });
  const input = () => emit(registered, 'agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } });
  emit(registered, 'agent/created', { agent });
  const light = registered.sections[0];
  assert.ok(light.text.length < 130 && light.text.includes('非平凡'));
  assert.equal((await status()).policy, 'guide');
  assert.match((await command('status')).text, /auto.*简短引导/);
  assert.equal((await command('help')).kind, 'success');
  assert.equal((await command('init --dry-run')).kind, 'error');
  for (const raw of ['off --yes', 'reset bad', 'reset --global --global', 'on --GLOBAL', 'off --global extra']) {
    assert.equal((await command(raw)).kind, 'error', raw);
  }
  assert.equal((await status()).mode, 'auto');
  assert.equal(existsSync(join(cwd, '.agents')), false);
  assert.equal((await command('init')).kind, 'success');
  input();
  assert.equal(registered.sections[0], light, '空树不激活');
  mkdirSync(join(cwd, '.agents', 'notes', 'implemented', 'process'));
  const note = join(cwd, '.agents', 'notes', 'implemented', 'process', '2026-01-01-first.md');
  writeFileSync(note, '# Agent Note: 首篇\n\nStatus: implemented\n');
  input(); input();
  assert.equal(registered.sections.length, 1);
  assert.equal(registered.sectionsDisposed, 1);
  assert.equal((await status()).policy, 'full');
  assert.match(registered.sections[0].text, /Note-Ref.*Note-Skip/);
  assert.ok(registered.sections[0].text.length < 500);
  cwd = other;
  for (const f of registered.listeners.get('session/event')) f(session, { type: 'workspace-root/change' });
  assert.equal((await status()).policy, 'guide');
  await command('on --global');
  assert.equal((await status()).mode, 'always');
  assert.equal((await status()).policy, 'full');
  await command('off');
  await command('reset --global');
  assert.equal(registered.sections.length, 0);
  assert.equal((await status()).mode, 'off');
  await command('reset');
  assert.equal((await status()).mode, 'auto');
  assert.equal((await status()).policy, 'guide');
  emit(registered, 'agent/disposed', { agent: { id: agent.id } });
  input();
  assert.equal(registered.sections.length, 0);
});

test('显式模式优先于旧配置，禁用规范不影响技能，子任务提示交主控', async t => {
  for (const [config, expected] of [
    [{ mode: 'off', enabled: true }, 'off'], [{ mode: 'always', enabled: false }, 'full'],
    [{ enabled: true }, 'full'], [{ mode: 'always', injectPolicy: false }, 'off']
  ]) {
    const { dir, file } = tempState();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { registered } = mount({ stateFile: file, config });
    const agent = { id: 'sub', session: { header: { origin: 'subagent' } }, ctx: { systemPrompt: ctxPrompt(registered) } };
    emit(registered, 'agent/created', { agent });
    assert.equal(registered.providers.length, 1);
    const status = await registered.tools.find(t => t.name === 'agent_notes_status').execute({}, { agent });
    assert.equal(status.policy, expected);
    if (expected === 'full') assert.match(registered.sections[0].text, /主控/);
    else assert.equal(registered.sections.length, 0);
  }
});

test('关闭工具或命令时，会话规范只提可用的入口', t => {
  for (const config of [{ registerTools: false }, { registerCommands: false }]) {
    const { dir, file } = tempState();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { registered } = mount({ stateFile: file, config: { mode: 'always', ...config } });
    const agent = { id: 'custom', ctx: { systemPrompt: ctxPrompt(registered) } };
    emit(registered, 'agent/created', { agent });
    const text = registered.sections[0].text;
    assert.equal(text.includes('agent_notes_gate'), config.registerTools !== false);
    assert.equal(text.includes('sync-skill'), config.registerCommands !== false);
    assert.match(text, /新决定必写.*Note-Ref.*按需.*Note-Skip/);
  }
});

// 走 apply 注册的真实监听器，查会话级工具、提示与收件箱，不用状态工具代替挂载结果。
function eventProject(t) {
  const { dir, file } = tempState();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'app');
  const src = join(repo, 'src');
  const other = join(dir, 'app-old');
  for (const path of [join(repo, '.git'), src, other]) mkdirSync(path, { recursive: true });
  const sessions = new Map();
  const resolved = [];
  const { registered } = mount({ stateFile: file, config: {}, sessions, workingDirectory: {
    get(session) { resolved.push(session.id); return session.header.cwd; }
  } });
  function event(name, ...args) {
    const listeners = registered.listeners.get(name);
    assert.ok(listeners?.length, name);
    for (const listener of listeners) assert.equal(listener(...args), undefined);
  }
  function open(id, cwd) {
    const session = { id, header: { cwd } };
    sessions.set(id, session);
    const tools = new Map();
    const messages = [];
    const agent = { id, session, inject(message) { messages.push(message.content[0].text); },
      ctx: { systemPrompt: registered.prompt, tools: { register(tool) {
        assert.equal(tools.has(tool.name), false);
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      } } } };
    event('agent/created', { agent });
    const result = (name, value) => event('tools/result', { agent, name }, { isError: false, value });
    return { agent, session, tools, messages, result,
      section: () => registered.sections.find(s => s.name === `agent-notes:policy:${id}`),
      search: () => tools.get('agent_notes_search').execute({}, { agent }),
      read: path => result('read', { path, lines: [{ number: 1, text: readFileSync(path, 'utf8') }] })
    };
  }
  function note(slug, title, body, lifecycle = 'implemented') {
    const folder = join(repo, '.agents', 'notes', lifecycle, 'feature');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `2026-01-01-${slug}.md`);
    writeFileSync(path, `# Agent Note: ${title}\n\nStatus: ${lifecycle}\n\n## Decision\n${body}\n`);
    return path;
  }
  function source(name) {
    const path = join(src, `${name}.ts`);
    writeFileSync(path, '源码内容不进收件箱');
    return path;
  }
  return { repo, src, other, open, event, resolved, note, source };
}

function visits() {
  const { hits, misses } = noteCacheStats();
  return hits + misses;
}

test('同项目写入首篇、补丁删除末篇：根目录和子目录同步挂卸，不重判其他项目', async t => {
  const { repo, src, other, open, resolved, note, source } = eventProject(t);
  const lib = join(repo, 'lib');
  mkdirSync(lib);
  const writer = open('writer', repo);
  const reader = open('reader', src);
  const sibling = open('sibling', lib);
  const outside = open('outside', other);
  const guide = outside.section();
  assert.equal(reader.tools.size, 0);
  assert.doesNotMatch(reader.section().text, /Note-Ref/);
  const path = note('first', '首篇', '使用 `src/main.ts`。');
  resolved.length = 0;
  const readme = join(repo, 'README.md');
  writeFileSync(readme, '项目说明');
  writer.result('write', { path: readme });
  assert.deepEqual(resolved, [], '普通 Markdown 不是笔记变化');
  writer.result('write', { path });
  assert.deepEqual(resolved.sort(), ['reader', 'sibling', 'writer']);
  for (const live of [writer, reader, sibling]) {
    assert.match(live.section().text, /Note-Ref/);
    assert.equal(live.tools.size, 5);
  }
  assert.equal((await reader.search()).items[0].title, '首篇');
  reader.read(source('main'));
  await flush();
  assert.match(reader.messages[0], /首篇/);
  const old = reader.tools.get('agent_notes_search');
  writeFileSync(readme, '清理笔记后的说明');
  rmSync(path);
  resolved.length = 0;
  writer.result('apply_patch', { phase: 'commit', affectedPaths: [readme, path] });
  assert.deepEqual(resolved.sort(), ['reader', 'sibling', 'writer']);
  for (const live of [writer, reader, sibling]) {
    assert.equal(live.tools.size, 0);
    assert.doesNotMatch(live.section().text, /Note-Ref/);
  }
  assert.equal((await old.execute({}, { agent: reader.agent })).ok, false);
  assert.equal(outside.section(), guide);
  assert.equal(outside.tools.size, 0);
});

function markerPath(...parts) {
  const dir = join(...parts);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'SKILL.md');
}

const markerText = '---\nname: agent-notes\ndescription: decision notes\n---\n';

test('项目技能：同名文档、无关技能和嵌套仓的标记不重扫父仓', t => {
  const { repo, src, other, open, resolved, note } = eventProject(t);
  note('first', '父仓已有笔记', '不应重扫。');
  const nested = join(repo, 'nested');
  mkdirSync(join(nested, '.git'), { recursive: true });
  const app = open('app', repo);
  const reader = open('reader', src);
  const child = open('nested', nested);
  const outside = open('outside', other);
  assert.equal(reader.tools.size, 5);
  assert.equal(child.tools.size, 0);
  resolved.length = 0;
  function write(live, path) {
    const before = visits();
    writeFileSync(path, markerText);
    live.result('write', { path });
    return { sessions: resolved.splice(0), visits: visits() - before };
  }
  assert.deepEqual({
    docs: write(app, markerPath(repo, 'docs')),
    unrelated: write(app, markerPath(repo, '.agents', 'skills', 'unrelated')),
    nested: write(child, markerPath(nested, '.agents', 'skills', 'agent-notes'))
  }, {
    docs: { sessions: [], visits: 0 },
    unrelated: { sessions: [], visits: 0 },
    nested: { sessions: ['nested'], visits: 0 }
  });
  assert.match(child.section().text, /Note-Ref/);
  assert.equal(child.tools.size, 5);
  assert.equal(outside.tools.size, 0);
});

test('项目技能：根标记新增、跨目录移动与删除按新旧路径挂卸工具和规范', t => {
  const { repo, src, open, resolved } = eventProject(t);
  const lib = join(repo, 'lib');
  const root = markerPath(repo, 'skills', 'agent-notes');
  const local = markerPath(src, '.claude', 'skills', 'write-notes-like-deepseek');
  const sibling = markerPath(lib, '.agents', 'skills', 'agent-notes');
  const app = open('app', repo);
  const peers = [app, open('src', src), open('lib', lib)];
  const all = ['app', 'lib', 'src'];
  function check(changed, active) {
    assert.deepEqual(resolved.splice(0).sort(), changed);
    for (const peer of peers) {
      const full = active.includes(peer.agent.id);
      assert.equal(peer.tools.size, full ? 5 : 0);
      assert.equal(peer.section().text.includes('Note-Ref'), full);
    }
  }
  check(all, []);
  writeFileSync(root, markerText);
  app.result('write', { path: root });
  check(all, all);
  renameSync(root, local);
  app.result('apply_patch', { phase: 'commit', affectedPaths: [root, local] });
  check(all, ['src']);
  renameSync(local, sibling);
  app.result('apply_patch', { phase: 'commit', affectedPaths: [local, sibling] });
  check(['lib', 'src'], ['lib']);
  rmSync(sibling);
  app.result('apply_patch', { phase: 'commit', affectedPaths: [sibling] });
  check(['lib'], []);
});

test('提醒合批：同轮只查一次，普通编辑不重扫，同项目笔记编辑和新一轮允许重查', async t => {
  const { repo, src, open, event, resolved, note, source } = eventProject(t);
  const path = note('one', '首篇', '没有关联');
  const reader = open('reader', src);
  const writer = open('writer', repo);
  assert.equal((await reader.search()).total, 1);
  const files = Array.from({ length: 25 }, (_, i) => source(i));
  const before = visits();
  for (const file of files) reader.read(file);
  await flush();
  assert.equal(visits() - before, 1, '一批 25 个文件只枚举一次笔记树');
  assert.deepEqual(reader.messages, []);
  resolved.length = 0;
  writeFileSync(files[0], '改动源码');
  reader.result('edit', { path: files[0] });
  for (const file of files) reader.read(file);
  await flush();
  assert.equal(visits() - before, 1, '无关写入不能使检查缓存失效');
  assert.deepEqual(resolved, []);
  note('one', '首篇', '明确引用 `src/0.ts`');
  writer.result('edit', { path });
  reader.read(files[0]);
  await flush();
  assert.match(reader.messages[0], /首篇/);
  note('two', '外部补充', '`src/0.ts`');
  reader.read(files[0]);
  await flush();
  assert.equal(reader.messages.length, 1);
  event('agent/inbox/inserted', { agent: reader.agent, message: { source: { kind: 'user' } } });
  reader.read(files[0]);
  await flush();
  assert.match(reader.messages[1], /外部补充/);
  assert.doesNotMatch(reader.messages[1], /首篇/);
  note('three', '下一轮', '`src/0.ts`');
  event('session/event', reader.session, { type: 'turn/start', data: { turn: 3 } });
  reader.read(files[0]);
  await flush();
  assert.match(reader.messages[2], /下一轮/);
  assert.doesNotMatch(reader.messages[2], /首篇|外部补充/);
});

test('提醒批次最多 128 个路径，连续 128 次未命中后同轮第 129 个仍能命中', async t => {
  const { repo, open, note, source } = eventProject(t);
  note('target', '命中目标', '`src/128.ts`');
  const reader = open('reader', repo);
  assert.equal((await reader.search()).total, 1);
  const before = visits();
  for (let i = 0; i < 129; i++) reader.read(source(i));
  await flush();
  assert.equal(reader.messages.length, 1);
  assert.match(reader.messages[0], /命中目标/);
  assert.equal(visits() - before, 2, '前 128 个与第 129 个分两批查');
});

test('同批跨文件按否决、替代和兼容性取前三条，Agent 独立，切回同目录也丢弃旧批次', async t => {
  const { repo, other, open, event, note, source } = eventProject(t);
  note('base', '一般决定', '`src/a.ts`、`src/b.ts`');
  note('avoid', '曾经否决', '`src/a.ts`', 'rejected');
  note('changed', '替代方案', '`src/b.ts`');
  note('compat', '兼容性', '`src/c.ts`，正文不得注入');
  const [a, b, c] = ['a', 'b', 'c'].map(source);
  const main = open('main', repo);
  const peer = open('peer', repo);
  assert.equal((await main.search()).total, 4);
  for (const file of [a, a, b, c]) main.read(file);
  peer.read(a);
  for (const cwd of [other, repo]) {
    peer.session.header.cwd = cwd;
    event('worktree/session-changed', peer.session);
  }
  peer.read(c);
  await flush();
  assert.equal(main.messages.length, 1);
  assert.match(main.messages[0], /曾经否决.*替代方案.*兼容性/);
  assert.equal(peer.messages.length, 1);
  assert.match(peer.messages[0], /兼容性/);
  assert.doesNotMatch(peer.messages[0], /曾经否决|替代方案/);
  for (const text of [...main.messages, ...peer.messages]) {
    assert.doesNotMatch(text, /一般决定|正文不得注入|源码内容|src[/]/);
  }
  event('session/event', main.session, { type: 'turn/start', data: { turn: 2 } });
  main.read(a);
  await flush();
  assert.equal(main.messages.length, 1, '新一轮不重置每个 Agent 的三条上限');
});
