/**
 * 实机证据：证明插件挂进 DSH 后，技能/工具/命令**真的被宿主注册表接受**。
 *
 * 与 integration.test.mjs 的区别：那边用自建的服务实现验证契约；这边用
 * DSH 自带的真实服务类（SkillRegistry / ToolsService / CommandRuntime / SystemPrompt），
 * 先经原生工具管线，再经只读 run_code 运行时验证两种实际入口。
 *
 * 用法：node tools/live-evidence.mjs
 */
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply as applyPlugin } from '../lib/index.js';
import { verifyPtc } from './live-ptc.mjs';

/**
 * 定位 DSH 自身的安装位置。
 *
 * 不硬编码本机路径（那会让别人跑不起来，也会把机器信息带进公开仓库）。
 * 顺序：$DSH_DIST（显式指向 dsh 的 lib/bin.js）→ $DSH_HOME 推断 →
 * 从常见位置探测。探测不到时明确失败，不伪造证据。
 *
 * @returns {string | undefined} dsh 的 bin.js 绝对路径。
 */
function findDshDist() {
  const explicit = process.env.DSH_DIST;
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim();

  const { existsSync, readdirSync } = createRequire(import.meta.url)('node:fs');
  const { dirname, resolve } = createRequire(import.meta.url)('node:path');
  const { homedir } = createRequire(import.meta.url)('node:os');
  const candidates = [];
  const rel = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');

  /** 收一批候选：$DSH_HOME、~/.dsh，以及每个 profile 的 node_modules。 */
  const addHome = (home) => {
    if (typeof home !== 'string' || home.trim() === '') return;
    const base = resolve(home.trim());
    candidates.push(join(base, rel));
    const profiles = join(base, 'profiles');
    if (!existsSync(profiles)) return;
    try {
      for (const entry of readdirSync(profiles, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(join(profiles, entry.name, rel));
      }
    } catch {
      // 不可枚举就跳过。
    }
  };

  addHome(process.env.DSH_HOME);
  addHome(join(homedir(), '.dsh'));

  // 从本文件向上逐级找（覆盖「插件装在 DSH 的依赖树里」的布局）。
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 12; depth += 1) {
    candidates.push(join(cursor, rel));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const DSH_DIST = findDshDist();

/**
 * 从 DSH 自己的依赖树里解析一个包（这是唯一可解析的位置）。
 *
 * 关键细节：`createRequire` 的入参必须是**文件名**。传一个目录（例如直接把
 * `$DSH_DIST` 指到 `.../dependencies/dsh`）时，Node 会退到它的**父目录**去找
 * `node_modules`，结果是 `Cannot find module '@deepseek-ai/cordis'` ——
 * 依赖明明就在 `.../dependencies/dsh/node_modules/@deepseek-ai/cordis`。
 * 所以这里先把目录补成 `package.json`，让解析锚在所给目录内部。
 *
 * @param {string} specifier 包名。
 * @returns {any} 该包的模块命名空间。
 */
function loadFromDsh(specifier) {
  const anchor = (() => {
    try {
      return statSync(DSH_DIST).isDirectory() ? join(DSH_DIST, 'package.json') : DSH_DIST;
    } catch {
      return DSH_DIST;
    }
  })();
  const require = createRequire(anchor);
  const resolved = require.resolve(specifier);
  return createRequire(resolved)(specifier);
}

let failures = 0;

/**
 * 断言并报告。
 *
 * @param {boolean} condition 条件。
 * @param {string} label 证据说明。
 */
function check(condition, label) {
  if (condition) {
    console.log(`  ✔ ${label}`);
  } else {
    console.error(`  ✖ ${label}`);
    failures += 1;
  }
}

if (DSH_DIST === undefined) {
  // 找不到 DSH 必须明确失败——静默「通过」等于假绿。
  console.error('找不到 DSH 安装位置，无法验证真实服务类。');
  console.error('请设 DSH_DIST 指向 dsh 的 lib/bin.js，或设 DSH_HOME 指向 Harness home 后重试。');
  process.exit(2);
}

const cordis = loadFromDsh('@deepseek-ai/cordis');
const skillMod = loadFromDsh('@deepseek-ai/dsh-skill');
const toolsMod = loadFromDsh('@deepseek-ai/dsh-tools');
const commandsMod = loadFromDsh('@deepseek-ai/dsh-commands');

console.log('用 DSH 自带的真实服务类验证注册');
console.log(`  DSH 位置: ${DSH_DIST}\n`);
console.log(`  技能、工具、命令: ${skillMod.SkillRegistry.name}, ${toolsMod.ToolsService.name}, ${commandsMod.CommandRuntime.name}\n`);

const ctx = new cordis.Context();

// 装真实服务：SkillRegistry 作为 Service 子类，构造时即向 ctx 注册自己，
// 因此不需要（也不允许）再 provide 一次。
const skills = new skillMod.SkillRegistry(ctx);
check(ctx.get('skills') !== undefined, 'SkillRegistry 已自动注册为 ctx.skills');

const { createScope } = loadFromDsh('@deepseek-ai/dsh-scope');
const { SystemPrompt } = loadFromDsh('@deepseek-ai/dsh-system-prompt');
const { NativeToolRegistry } = loadFromDsh('@deepseek-ai/dsh-tools/pipeline');

// 只构造隔离的服务与输入。没有启动第二个 DSH，也不读取用户会话。
const value = v => ({ get: () => v });
const system = new SystemPrompt(ctx, { toolOrder: value(), includeRuntimeContext: value(false),
  includeHarnessIdentity: value(false), personaPrefix: value(''), personaSuffix: value('') });
const tools = new toolsMod.ToolsService(ctx);
tools.setRoot(new NativeToolRegistry());
const commands = new commandsMod.CommandRuntime(ctx);
const agent = { id: 'sample' };
const scope = createScope(ctx, agent);
agent.ctx = scope.ctx;
// 该 CLI 只用临时项目，不能沿用进程外传入的用户笔记根。
delete process.env.AGENT_NOTE_ROOT;
const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-notes-live-'));
const stateDir = join(root, 'project');
try {
  mkdirSync(stateDir);
  const session = { id: agent.id, header: { cwd: stateDir } };
  ctx.provide('agents');
  ctx.set('agents', { list: () => [agent] });
  ctx.provide('sessions');
  ctx.set('sessions', new Map([[agent.id, session]]));

  console.log('[技能] 经真实 SkillRegistry 注册与查询');
  applyPlugin(ctx, { stateFile: join(stateDir, 'state.json'), notesRoot: join(stateDir, '.agents', 'notes'),
    autoUpdate: false, skillDir: join(stateDir, 'skill') });

  const listed = await skills.list({});
  const found = listed.find((entry) => entry.name === 'agent-notes');
  check(found !== undefined, `SkillRegistry.list() 返回了 agent-notes（共 ${listed.length} 项）`);
  if (found !== undefined) {
    check(found.source === 'bundled', `source 为 bundled（实际 ${found.source}）`);
    check(found.invocation.modelInvocable === true, '模型可调用');
    check(found.invocation.userInvocable === true, '用户可调用');
    check(typeof found.description === 'string' && found.description.length > 10, 'description 非空');
  }

  const loaded = await skills.get('agent-notes', {});
  check(loaded !== undefined, 'SkillRegistry.get() 取到完整定义');
  if (loaded !== undefined) {
    check(typeof loaded.content === 'string' && loaded.content.length > 500, `正文长度 ${loaded.content?.length ?? 0} > 500`);
    check(loaded.content.startsWith('---') === false, '正文已剥掉 frontmatter');
    check(loaded.resourceBase?.kind === 'directory', 'resourceBase 指向目录（相对引用可解析）');
  }

  // 按名字找不到时必须返回 undefined，而不是抛 —— 这是宿主契约。
  const missing = await skills.get('definitely-not-a-skill-zzz', {});
  check(missing === undefined, '未知名技能返回 undefined（契约）');

  console.log('[会话] 真实命令、作用域、系统提示和工具执行；工作目录与 Agent 收件箱使用隔离样本');
  await ctx.flush?.();
  const command = commands.find(agent, 'agent-notes');
  check(typeof command?.handler === 'function', '命令可发现');
  const invoke = rawInput => command.handler({ rawInput, agent });
  async function inspectPrompt(label, count, level) {
    const { sections, tools: schemas } = await system.assemble({ scope: agent });
    const prompt = sections.find(s => s.name.startsWith('agent-notes:policy:'))?.text ?? '';
    const size = JSON.stringify(schemas).length;
    const matches = level === 'off' ? !prompt : level === 'guide' ? prompt.includes('非平凡') && prompt.length < 130
      : prompt.includes('Note-Ref') && prompt.length < 500;
    // 用宿主实际投影的 JSON 而不是定义对象，避免只省正文却膨胀工具声明。
    const budget = level === 'full' ? 1913 : 550;
    check(matches && schemas.length === count && prompt.length + size <= budget,
      `${label}：规范 ${prompt.length} 字符，${schemas.length} 个工具声明 ${size} 字符，合计预算 ${budget}`);
  }
  await inspectPrompt('普通目录', 2, 'guide');
  const init = await invoke('init');
  check(init.kind === 'success', '只初始化临时目录');
  const feature = join(stateDir, '.agents', 'notes', 'implemented', 'feature');
  mkdirSync(feature, { recursive: true });
  writeFileSync(join(feature, '2026-01-01-runtime.md'), [
    '# Agent Note: 验收样本', '', 'Status: implemented', '',
    '## Problem', '哪个文件负责示例？', '', '## Decision', '使用 `example.ts`。', '',
    '## Alternatives considered', '内联示例更短，但无法验证真实路径关联。', '',
    '## Consequences', '路径可追溯；改名需同步引用。', ''
  ].join('\n'));
  writeFileSync(join(stateDir, 'example.ts'), 'export {};');
  ctx.emit('worktree/session-changed', session);
  await inspectPrompt('已接入', 7, 'full');
  check(!tools.getRegistration('agent_notes_search'), '查询工具未泄漏到全局');
  let callId = 0;
  const invokeTool = async (name, args) => {
    const call = { type: 'tool-call', id: `live-${++callId}-${name}`, name, arguments: JSON.stringify(args) };
    const batch = await tools.execute({ agent, calls: [call], signal: new AbortController().signal });
    const result = batch.results[0].result;
    if (result.isError) throw new Error(`执行失败：${name}`);
    return result.value;
  };
  const foundNotes = await invokeTool('agent_notes_search', { query: '验收样本' });
  const note = await invokeTool('agent_notes_read', { id: foundNotes.items[0].id, section: 'decision' });
  check(note.content === '使用 `example.ts`。', '真实执行管线能够检索并按节读回');
  const source = { files: ['example.ts'] };
  check((await invokeTool('agent_notes_related', source)).items[0].id === note.id, '按路径找回同篇');
  check((await invokeTool('agent_notes_assess', source)).recommendation === 'update', '同决定建议更新');
  check((await invokeTool('agent_notes_health', {})).scanned === 1, '健康报告限当前项目');
  const messages = [];
  agent.inject = message => messages.push(message);
  const releaseRead = tools.register({ name: 'read', description: '读取隔离样本源码', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_, value) => [{ type: 'text', text: value.text }] },
    async execute() { const path = join(stateDir, 'example.ts'); return { path, text: readFileSync(path, 'utf8') }; } });
  await invokeTool('read', {});
  await invokeTool('read', {});
  await new Promise(resolve => setImmediate(resolve));
  check(messages.length === 1 && messages[0].content[0].text.includes(note.id), '宿主 tools/result 触发一次去重提醒');
  releaseRead();
  await invoke('off');
  await inspectPrompt('关闭后', 2, 'off');
  check(!tools.getRegistration('agent_notes_read', agent), '关闭时移除会话查询工具');

  console.log('[程序调用] 真实运行时、文件工具、工作目录、会话投影和生命周期');
  await verifyPtc(loadFromDsh, root, stateDir);
} finally {
  try { await scope.dispose(); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

console.log('');
if (failures > 0) {
  console.error(`实机证据未通过：${failures} 项`);
  process.exit(1);
}
console.log('实机证据通过：隔离样本经 DSH 注册、装配和执行。');
