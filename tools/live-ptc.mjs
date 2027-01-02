/**
 * 用独立的真实 DSH 程序调用服务核验模型可见的 SDK 和 run_code 分发。
 * 复用原生验收的临时项目；不启动服务器、模型或用户的会话。
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import * as plugin from '../lib/index.js';
import { PROJECTION_KEY } from '../lib/projection.js';
import { createStateStore } from '../lib/state.js';

// 传入只读运行时的程序不依赖宿主闭包；实际返回值在 tools/result 上逐项核对。
const program = [
  "await tools.agent_notes_status({});",
  "await tools.agent_notes_gate({});",
  "const search = await tools.agent_notes_search({ query: '验收样本' });",
  "const note = await tools.agent_notes_read({ id: search.items[0].id, section: 'Decision' });",
  "const files = ['example.ts'];",
  "await tools.agent_notes_related({ files });",
  "await tools.agent_notes_assess({ files });",
  "await tools.agent_notes_health({});",
  "await tools.read({ file_path: files[0], limit: 1 });",
  "await tools.read({ file_path: files[0], limit: 1 });",
  "inspect(note.id);",
].join('\n');

const basic = ['agent_notes_gate', 'agent_notes_status'];
const queries = ['assess', 'health', 'read', 'related', 'search'].map(name => `agent_notes_${name}`);

export async function verifyPtc(loadFromDsh, root, project) {
  const load = name => loadFromDsh(`@deepseek-ai/${name}`);
  const { Context } = load('cordis');
  const { SessionDataService, ArraySessionData } = load('dsh-session-data');
  const { checkSessionLog, buildSessionHeader, adoptSessionEvent } = load('dsh-session');
  const { createScope } = load('dsh-scope');
  const { ToolStep } = load('dsh-tools/pipeline');
  const { PtcToolRegistry } = load('dsh-tool-registry-ptc');
  const ctx = new Context();
  // Cordis 的默认候选仍叫 plugin，预发布版将同一生命周期入口改名为 use。
  const mount = (ctx.use ?? ctx.plugin).bind(ctx);
  const stateFile = join(root, 'state.json');
  const ordinary = join(root, 'ordinary');
  mkdirSync(ordinary);
  const mounts = [];
  const samples = [];
  let release, active;

  async function start(mod, key, config = {}) {
    const fiber = mount(mod, config);
    mounts.push(fiber);
    await fiber;
    if (key) assert.ok(ctx.get(key), `DSH 服务未就绪：${key}`);
  }

  // 仅会话容器与收件箱为样本；状态折叠、工作目录、事件序号由真实服务处理。
  function sample(id, cwd) {
    const log = checkSessionLog(id, buildSessionHeader(id, { cwd }), undefined, undefined, 'snapshot');
    const data = new ArraySessionData(log, ctx.sessionData);
    const session = {
      id, header: data.header, readonlyView: () => data.readonlyView(), get seq() { return data.seq; },
      append(type, payload) {
        const event = adoptSessionEvent({ type, seq: data.seq, time: Date.now(), data: payload });
        data.append([event]);
        ctx.emit('session/event', session, event);
        return event;
      }
    };
    const inbox = [];
    const agent = { id, session, inject: message => inbox.push(message) };
    const scope = createScope(ctx, agent);
    agent.ctx = scope.ctx;
    const result = { agent, session, scope, inbox };
    samples.push(result);
    return result;
  }

  try {
    await start(load('dsh-skill').SkillRegistry, 'skills');
    await start(SessionDataService, 'sessionData');
    await start(load('dsh-session-projection').default, 'sessionProjections');
    await start(load('dsh-fs-local').default, 'fs', { cwd: root });
    await start(load('dsh-subprocess-local').default, 'subprocess');
    await start(load('dsh-sandbox-local').default, 'sandbox');
    await start(load('dsh-sandbox-policy').default, 'sandboxPolicy', { workspaceRoot: root });
    await start(load('dsh-working-directory').default, 'workingDirectory', { defaultDirectory: root });
    await start(load('dsh-ptc-runtime-node').default, 'ptcRuntime');
    await start(load('dsh-system-prompt').SystemPrompt, 'systemPrompt', {
      includeRuntimeContext: false, includeHarnessIdentity: false
    });
    await start(load('dsh-tools').ToolsService, 'tools');
    assert.equal(ctx.sandboxPolicy.defaultMode, 'read-only');
    const registry = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' });
    release = registry.mountRoot();
    await start(load('dsh-tool-fs'), undefined, {
      read: true, readImage: false, write: false, edit: false, applyPatch: false
    });
    const { CommandRuntime } = load('dsh-commands');
    const commands = new CommandRuntime(ctx);
    const plain = sample('plain', ordinary);
    const target = sample('project', project);
    ctx.provide('agents');
    ctx.set('agents', { list: () => samples.map(s => s.agent) });
    ctx.provide('sessions');
    ctx.set('sessions', new Map(samples.map(s => [s.agent.id, s.session])));

    async function examine({ agent, session }, level, mounted = true) {
      const step = ToolStep.capture(ctx.tools, agent);
      assert.deepEqual(step.declarations.map(t => t.name), ['run_code']);
      const names = registry.bindings(agent, step).map(t => t.name).filter(n => n.startsWith('agent_notes_'));
      const expected = !mounted ? [] : level === 'full' ? [...basic, ...queries] : basic;
      assert.deepEqual(names.sort(), [...expected].sort());
      const { sections } = await ctx.systemPrompt.assemble({ scope: agent, toolStep: step });
      const sdk = sections.find(s => s.name === 'tools:sdk')?.text;
      assert.equal(sdk, registry.renderSdk(step));
      for (const name of [...basic, ...queries]) assert.equal(sdk.includes(name), expected.includes(name), name);
      const text = sections.find(s => s.name === `${plugin.name}:policy:${agent.id}`)?.text ?? '';
      assert.equal(text === '' ? 'off' : text.includes('Note-Ref') ? 'full' : 'guide', level);
      const view = ctx.sessionProjections.getProjections(session.readonlyView());
      assert.equal(view.error, undefined);
      assert.equal(Object.hasOwn(view.values, PROJECTION_KEY), mounted);
      console.log(`  ✔ ${agent.id}：${level}，SDK 暴露 ${names.length} 个笔记工具`);
      return step;
    }

    function checkProjection({ session }, enabled, overridden, global = null) {
      const view = ctx.sessionProjections.getProjections(session.readonlyView());
      assert.equal(view.error, undefined);
      assert.deepEqual(view.values[PROJECTION_KEY], { enabled, session: overridden, global });
    }

    const command = async (sample, rawInput, expected = { enabled: rawInput === 'on', session: true, global: null }) => {
      // 快照会重新读镜像，不能证明宿主在命令成功后真的推送了它。
      let last;
      const stop = ctx.sessionProjections.onChanged((session, key, value) => {
        if (session === sample.session && key === PROJECTION_KEY) last = value;
      });
      try {
        const execution = await commands.execute(sample.agent, `/${plugin.name} ${rawInput}`, [], AbortSignal.timeout(10000));
        assert.equal(execution?.result.kind, 'success');
        assert.deepEqual(last, expected, `投影末帧：${rawInput}`);
        assert.equal(createStateStore(ctx, stateFile).global() ?? null, expected.global);
        checkProjection(sample, expected.enabled, expected.session, expected.global);
      } finally { stop(); }
    };
    const override = ({ agent }) => createStateStore(ctx, stateFile).session(agent);
    active = mount(plugin, { stateFile, skillDir: join(root, 'skill'), autoUpdate: false });
    await active;
    assert.equal(ctx.workingDirectory.get(target.session), project);
    await examine(plain, 'guide');
    const toolStep = await examine(target, 'full');
    checkProjection(plain, true, false);
    checkProjection(target, true, false);
    assert.ok(!ctx.tools.getRegistration('agent_notes_search'));
    await runProgram(ctx, target, toolStep, project);
    assert.equal(plain.inbox.length, 0);

    await command(target, 'off --global', { enabled: false, session: false, global: false });
    await command(target, 'on --global', { enabled: true, session: false, global: true });
    await command(target, 'reset --global', { enabled: true, session: false, global: null });
    await command(target, 'off');
    assert.equal(override(target), false);
    await examine(target, 'off');
    await command(plain, 'on');
    assert.equal(override(plain), true);
    await examine(plain, 'full');
    ctx.emit('workspace/session-deleted', { sessionIds: [target.agent.id] });
    assert.equal(override(target), undefined);
    assert.equal(override(plain), true);
    await examine(target, 'full');
    await active.dispose();
    active = undefined;
    await examine(target, 'off', false);
    assert.ok(!commands.find(target.agent, plugin.name));
    console.log('  ✔ 删除只清理目标覆盖；卸载移除命令、工具和投影');
  } finally {
    await active?.dispose();
    for (const { scope } of samples) await scope.dispose();
    await release?.();
    for (const fiber of mounts.reverse()) await fiber.dispose();
  }
}

async function runProgram(ctx, { agent, inbox }, toolStep, cwd) {
  const results = new Map();
  const reads = [];
  ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'read') reads.push(result.value?.path);
    if (exec.name.startsWith('agent_notes_') && result.isError === false) results.set(exec.name, result.value);
  });
  const call = { type: 'tool-call', id: 'live-ptc', name: 'run_code',
    arguments: JSON.stringify({ description: '只读核查隔离笔记和重复读取提醒', code: program, timeoutMs: 30000 }) };
  const batch = await ctx.tools.execute({ agent, toolStep, calls: [call], signal: AbortSignal.timeout(35000) });
  const result = batch.results[0].result;
  assert.equal(result.isError, false, result.content?.find(c => c.type === 'text')?.text);
  assert.deepEqual([...results.keys()].sort(), [...basic, ...queries].sort());
  const status = results.get('agent_notes_status');
  assert.equal(status.cwd, cwd);
  assert.ok(status.active && status.policy === 'full' && status.autoUpdate === false);
  const gates = results.get('agent_notes_gate');
  assert.equal(gates.noteCount, 1);
  assert.deepEqual(gates.results.map(g => g.exitCode), [0, 0, 0], JSON.stringify(gates.results));
  assert.equal(gates.passed, true);
  const id = 'implemented/feature/2026-01-01-runtime.md';
  assert.equal(results.get('agent_notes_search').items[0].id, id);
  assert.equal(results.get('agent_notes_read').content, '使用 `example.ts`。');
  assert.equal(results.get('agent_notes_related').items[0].id, id);
  assert.equal(results.get('agent_notes_assess').recommendation, 'update');
  assert.equal(results.get('agent_notes_health').scanned, 1);
  assert.deepEqual(reads, [join(cwd, 'example.ts'), join(cwd, 'example.ts')]);
  await flush();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].source?.form, 'notice');
  assert.ok(inbox[0].content[0].text.includes(id));
  console.log('  ✔ run_code 实调 7 个工具，三项门禁通过；真实读取两次，隔离收件箱收到一次提醒');
}
