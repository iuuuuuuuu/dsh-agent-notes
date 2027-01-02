/**
 * 投影与客户端契约测试。
 *
 * 重点不是「跑通」，而是把两类**会让徽标撒谎**的错误钉死：
 *   1. 语义错位：裸调用 `/agent-notes`（查状态）被当成 reset，
 *      `on --global` 被当成本会话覆盖 —— 徽标就会显示错的开/关。
 *   2. 引用错位：无关事件返回新引用（白白重算）或全局操作返回原引用
 *      （视图不重算、徽标停在旧值）。
 *
 * 另外校验客户端 bundle 的信封契约：id 必须等于包名，
 * 否则浏览器加载器会拒绝这个模块。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROJECTION_KEY, COMMAND_NAME, emptyProjectionState, parseSwitchArg,
  isGlobalSwitch, applyProjection, registerProjection, mirrorPath, writeMirror, readMirror
} from '../lib/projection.js';
import { mountHarness } from './harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 造一个 command/run 事件。 */
function runEvent(args, seq = 1, commandId) {
  return { type: 'command/run', seq, data: { name: COMMAND_NAME, args, ...(commandId && { commandId }) } };
}

function doneEvent(commandId, kind = 'success', seq = 2) {
  return { type: 'command/done', seq, data: { commandId, kind } };
}

function projectionFor(stateFile) {
  let definition;
  const ctx = {
    inject: (_deps, callback) => callback(ctx), effect: callback => callback(),
    sessionProjections: { register(value) { definition = value; } }
  };
  registerProjection(ctx, stateFile);
  assert.equal(definition.key, PROJECTION_KEY);
  return definition;
}

test('投影：开启命令把状态置为开', () => {
  const next = applyProjection(emptyProjectionState(), runEvent('on', 7));
  assert.equal(next.enabled, true, 'on 必须置为开');
  assert.equal(next.seq, 7, 'seq 应记录事件位置');
});

test('投影：关闭命令把状态置为关', () => {
  const next = applyProjection(emptyProjectionState(), runEvent('off', 3));
  assert.equal(next.enabled, false, 'off 必须置为关');
});

test('投影：裸调用是查状态，绝不能当成 reset', () => {
  // 先开，再裸调用；裸调用不得改变已开的状态。
  const opened = applyProjection(emptyProjectionState(), runEvent('on', 1));
  const afterBare = applyProjection(opened, runEvent('', 2));
  assert.equal(afterBare, opened, '裸调用必须返回原引用（不改状态）');
  assert.equal(afterBare.enabled, true, '裸调用后仍应为开');

  assert.equal(parseSwitchArg(''), undefined, '空参数不解析成开关意图');
});

test('投影：on --global 不动本会话覆盖，但必须触发视图重算', () => {
  assert.equal(parseSwitchArg('on --global'), undefined, '--global 不是本会话意图');
  assert.equal(isGlobalSwitch('on --global'), true, 'on --global 是全局操作');

  const base = applyProjection(emptyProjectionState(), runEvent('on', 1));
  const afterGlobal = applyProjection(base, runEvent('off --global', 2));
  assert.notEqual(afterGlobal, base, '全局操作必须返回新引用，否则视图不重算');
  assert.equal(afterGlobal.enabled, true, '本会话覆盖不受 --global 影响');
});

test('投影：status/gate/init 与无关命令都不改状态', () => {
  const base = applyProjection(emptyProjectionState(), runEvent('on', 1));
  for (const args of ['status', 'gate', 'gate tree', 'init', 'bogus']) {
    assert.equal(applyProjection(base, runEvent(args, 2)), base, `${args} 不得改状态`);
  }
  const other = { type: 'command/run', seq: 3, data: { name: 'permission', args: 'off' } };
  assert.equal(applyProjection(base, other), base, '别的命令不得改状态');
});

test('投影：孤立的 command/done 不能改变开关', () => {
  const base = emptyProjectionState();
  const done = { type: 'command/done', seq: 2, data: { name: COMMAND_NAME, kind: 'success' } };
  assert.equal(applyProjection(base, done), base, 'command/done 不带 args，不能据它改状态');
});

test('投影：仅匹配成功回执，跨检查点重放与完整日志一致', t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projection = projectionFor(join(dir, 'state.json'));
  assert.equal(projection.stateVersion, 2);
  const initial = projection.init();
  const run = runEvent('off', 1, 'local');
  const waiting = projection.apply(initial, run);
  assert.equal(waiting.enabled, null);
  assert.equal(projection.wire.view(waiting), projection.wire.view(initial), '等待结果不发布新状态');
  for (const other of [runEvent('status', 2, 'other'), runEvent('on --yes', 3, 'bad'), doneEvent('other')]) {
    assert.equal(projection.apply(waiting, other), waiting);
  }
  const done = doneEvent('local', 'success', 4);
  const restored = projection.stateSchema.parse(JSON.parse(JSON.stringify(waiting)));
  const result = projection.apply(restored, done);
  assert.deepEqual(result, [run, done].reduce(projection.apply, initial));
  assert.deepEqual(projection.wire.view(result), { enabled: false, global: null, session: true });
  assert.equal(projection.apply(result, done), result, '重复回执不能重复生效');
});

test('投影：真实写盘失败时，会话与全局开关均不提前生效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, 'not-a-directory');
  writeFileSync(parent, '占用配置目录');
  const stateFile = join(parent, 'state.json');
  const { registered } = mountHarness({ stateFile });
  const command = registered.commands.find(item => item.name === COMMAND_NAME);
  const projection = projectionFor(stateFile);
  const initial = projection.init();
  const before = projection.wire.view(initial);
  for (const rawInput of ['off', 'off --global']) {
    const waiting = projection.apply(initial, runEvent(rawInput, 1, rawInput));
    assert.equal(projection.wire.view(waiting), before);
    const result = await command.handler({ rawInput, agent: { id: 'current' } });
    assert.equal(result.kind, 'error');
    const failed = projection.apply(waiting, doneEvent(rawInput, result.kind));
    assert.deepEqual(failed, initial);
    assert.equal(projection.wire.view(failed), before);
  }
});

test('投影：交错命令按作用域独立结算，迟到和失败的回执不能覆盖较新的成功', () => {
  const fold = (...events) => events.reduce(applyProjection, emptyProjectionState());
  const older = runEvent('off', 1, 'older');
  const newer = runEvent('on', 2, 'newer');
  const global = runEvent('reset --global', 3, 'global');
  const waiting = fold(older, newer, global, doneEvent('newer', 'success', 4));
  assert.equal(waiting.enabled, true);
  assert.equal(applyProjection(waiting, doneEvent('older', 'success', 5)), waiting);
  const reset = applyProjection(waiting, doneEvent('global', 'success', 6));
  assert.equal(reset.lastArg, 'reset --global');
  assert.equal(reset.enabled, true);
  assert.equal(fold(older, newer, doneEvent('newer', 'error', 3), doneEvent('older', 'success', 4)).enabled, false);
});

test('投影：交错的全局命令按当前镜像显示，回执先后不改变最终值', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-global-overlap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.json');
  const run = mountSwitch(file);
  const { init, apply, wire } = projectionFor(file);

  // 由真实命令写盘，单独控制日志回执顺序，不依赖宿主调度。
  const off = apply(init(), runEvent('off --global', 1, 'off'));
  await run('off --global');
  const waiting = apply(off, runEvent('on --global', 2, 'on'));
  assert.deepEqual(wire.view(waiting), { enabled: false, global: false, session: false });
  await run('on --global');
  const global = JSON.parse(readFileSync(file, 'utf8')).global;
  assert.equal(global, true);
  assert.equal(readMirror(file), global);
  const expected = { enabled: global, global, session: false };
  assert.deepEqual(wire.view(waiting), expected, '同一日志位置重新查快照也能读到已落盘的全局值');

  for (const [first, last] of [['off', 'on'], ['on', 'off']]) {
    const partial = apply(waiting, doneEvent(first, 'success', 3));
    assert.deepEqual(wire.view(partial), expected);
    const final = apply(partial, doneEvent(last, 'success', 4));
    assert.deepEqual(wire.view(final), expected);
  }
});

test('投影：无回执的命令有上限，不挤掉最新一次', () => {
  let state = emptyProjectionState();
  for (let i = 0; i < 64; i++) state = applyProjection(state, runEvent('on', i, String(i)));
  assert.equal(state.pending.length, 32);
  assert.equal(applyProjection(state, doneEvent('0')), state);
  const completed = applyProjection(state, doneEvent('63', 'success', 64));
  assert.equal(completed.enabled, true);
  assert.equal(completed.pending.length, 0);
});

test('投影：重复同一命令返回原引用（不触发无谓重算）', () => {
  const once = applyProjection(emptyProjectionState(), runEvent('on', 1));
  const twice = applyProjection(once, runEvent('on', 2));
  assert.equal(twice, once, '同参数重复必须返回原引用');
});

test('投影：reset 清除本会话覆盖', () => {
  const opened = applyProjection(emptyProjectionState(), runEvent('on', 1));
  const reset = applyProjection(opened, runEvent('reset', 2));
  assert.equal(reset.enabled, null, 'reset 后回到「未设置」');
});

test('投影：坏事件不抛（日志里可能有各种形状）', () => {
  const base = emptyProjectionState();
  for (const bad of [null, undefined, 42, 'x', {}, { type: 'command/run' }, { type: 'command/run', data: null }]) {
    assert.equal(applyProjection(base, bad), base, `坏输入 ${JSON.stringify(bad)} 必须原样返回`);
  }
});

test('镜像：写入后可读回，且与状态文件同目录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-'));
  try {
    const stateFile = join(dir, 'state.json');
    assert.equal(mirrorPath(stateFile), join(dir, 'global.json'), '镜像必须落在状态文件旁边');
    writeMirror(stateFile, true);
    assert.equal(readMirror(stateFile), true, '写 true 应读回 true');
    writeMirror(stateFile, false);
    assert.equal(readMirror(stateFile), false, '写 false 应读回 false');
    writeMirror(stateFile, null);
    assert.equal(readMirror(stateFile), null, 'null 表示未设置');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('镜像：损坏文件读成 null，不抛（显示乐观，但不崩）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-bad-'));
  try {
    const stateFile = join(dir, 'state.json');
    writeFileSync(mirrorPath(stateFile), '{ 这不是 JSON', 'utf8');
    assert.equal(readMirror(stateFile), null, '损坏时应为 null');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mountSwitch(stateFile) {
  const { registered } = mountHarness({ stateFile });
  const command = registered.commands.find(item => item.name === COMMAND_NAME);
  assert.ok(command, '应注册开关命令');
  return async rawInput => {
    const result = await command.handler({ rawInput, agent: { id: 'current' } });
    assert.equal(result.kind, 'success', result.text);
    return result.text;
  };
}

test('镜像：global.json 作状态文件，启动、命令写入和重载都保留完整状态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'global.json');
  const initial = { version: 1, global: true, pluginVersion: '1.2.3', sessions: { other: false } };
  writeFileSync(file, JSON.stringify(initial));
  const run = mountSwitch(file);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), initial, '启动同步也不能覆盖状态');
  await run('off --global');
  await run('on');
  const status = await mountSwitch(file)('status');
  assert.match(status, /全局默认: 关/);
  assert.match(status, /本会话\s*: 开/);
  assert.notEqual(mirrorPath(file), file);
  assert.equal(readMirror(file), false);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    ...initial, global: false, sessions: { other: false, current: true }
  });
});

test('镜像：同目录的不同自定义文件各自读回，互不覆盖', t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-custom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = ['state.json', '项目', '项目.json'].map(name => join(dir, name));
  writeMirror(files[0], true);
  writeMirror(files[1], false);
  writeMirror(files[2], null);
  assert.deepEqual(files.map(readMirror), [true, false, null]);
  writeMirror(files[2], true);
  writeMirror(files[0], null);
  assert.deepEqual(files.map(readMirror), [null, false, true]);
});

test('镜像：新位置被其他状态占用时，不能改写或读作镜像', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-occupied-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'custom.json');
  const occupied = mirrorPath(file);
  await mountSwitch(occupied)('off --global');
  const original = readFileSync(occupied, 'utf8');
  await mountSwitch(file)('on --global');
  assert.equal(readFileSync(occupied, 'utf8'), original);
  assert.equal(readMirror(file), null);
  assert.match(await mountSwitch(file)('status'), /全局默认: 开/);
});

test('镜像：先有镜像再用作状态，同值命令也必须真正保存', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-adopt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'custom.json');
  const original = mountSwitch(file);
  await original('off --global');
  const adopted = mirrorPath(file);
  const custom = mountSwitch(adopted);
  assert.match(await custom('status'), /全局默认: 未设置/);
  assert.doesNotMatch(await custom('off --global'), /原本就是该值/);
  await original('on --global');
  assert.deepEqual(JSON.parse(readFileSync(adopted, 'utf8')), { version: 1, global: false, sessions: {} });
  assert.match(await mountSwitch(adopted)('status'), /全局默认: 关/);
});

test('镜像：不能把尚未创建的自定义状态文件当作目录', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'an-mirror-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '.agent-notes-mirrors');
  await mountSwitch(file)('off --global');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).global, false);
  assert.match(await mountSwitch(file)('status'), /全局默认: 关/);
});

test('镜像：默认路径兼容旧接口，同目录改用 global.json 作状态后两者仍隔离', async t => {
  const home = mkdtempSync(join(tmpdir(), 'an-mirror-home-'));
  const previous = process.env.DSH_HOME;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.DSH_HOME = home;
  const legacy = join(home, 'agent-notes', 'global.json');
  assert.equal(mirrorPath(), legacy);
  await mountSwitch()('off --global');
  assert.equal(readMirror(), false);
  const custom = mountSwitch(legacy);
  assert.match(await custom('status'), /全局默认: 未设置/, '不能把默认镜像当成自定义状态载入');
  await custom('on --global');
  await custom('off');
  assert.equal(readMirror(), false, '旧位置被占用后，默认视图不应改读自定义状态');
  const defaults = mountSwitch();
  assert.notEqual(mirrorPath(), legacy, '默认镜像应避开已投入使用的状态文件');
  assert.deepEqual(JSON.parse(readFileSync(mirrorPath(), 'utf8')), { global: false });
  await defaults('reset --global');
  assert.equal(readMirror(), null);
  assert.equal(readMirror(legacy), true);
  const status = await mountSwitch(legacy)('status');
  assert.match(status, /全局默认: 开/);
  assert.match(status, /本会话\s*: 关/);
});

test('客户端 bundle：信封契约（id 必须等于包名）', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.ok(
    bundle.includes(`window.__ModuleLoader__.load({id:"${pkg.name}",factory:function(require){`),
    `bundle 必须以 load({id:"${pkg.name}"}) 开头，否则浏览器加载器会拒绝`
  );
  assert.ok(bundle.trimEnd().endsWith('}});'), 'bundle 必须闭合 load 调用');
});

test('客户端 bundle：注册 composer 开关 + 看板 tab，且不碰已废弃的槽位', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  assert.ok(bundle.includes('conversation.input.left'), '必须注册 composer 工具行左侧（截图里「完全权限」那排）');
  assert.ok(bundle.includes('conversation.view'), '必须注册看板 tab（与「轨迹」并排）');
  // 曾经还注册过输入框上方的 dock tag，按 Owner 要求已移除：
  // 工具行那一枚胶囊已足够表达启用状态，上方再来一条是冗余视觉噪声。
  assert.ok(!/inject\(\s*['"]conversation\.input\.dock['"]/.test(bundle),
    '不应注册 input.dock（上方冗余 tag 已按 Owner 要求移除）');
  assert.ok(!/inject\(\s*['"]conversation\.session\.header\.utilities['"]/.test(bundle),
    '不应注册 header.utilities（空会话下被 hideChrome 隐藏）');
  // 恰好两个 UI 入口：开关 + 看板。多出来就意味着又冒了第三个，需要显式确认。
  const registrations = bundle.match(/slots\.inject\(/g) ?? [];
  assert.equal(registrations.length, 2, `应注册两个槽位（开关 + 看板），实际 ${registrations.length} 个`);
  // 看板 tab 的 id 不能叫 trajectory —— 那是宿主内置轨迹视图的保留 id，
  // 且受 developerTools 开关限制，撞了会互相顶掉。
  assert.ok(!/id:\s*['"]trajectory['"]/.test(bundle), '不得占用宿主保留的 trajectory id');
  assert.ok(bundle.includes('agent-notes-board'), '看板 tab 应有自己的 id');
});

test('客户端 bundle：移除 tag 后不得留下孤儿引用', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  // 样式、文案、组件都该清干净。留着就是死代码，将来会误导维护者。
  for (const orphan of ['an-tag', 'tagSession', 'tagGlobal', 'AgentNotesTag']) {
    assert.ok(!bundle.includes(orphan), `残留孤儿引用: ${orphan}`);
  }
});

test('客户端 bundle：不再发命令、不再读投影，改问 status 端点', () => {
  /* 2026-11-12：输入区那个「笔记规范」开关被移除，看板改为自动出现。
     于是客户端**不该**再有任何写状态的通道 —— 否则会出现「界面没有按钮，
     但某处还能悄悄改开关」这种事实。这条用例钉住删除的彻底性。 */
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  assert.ok(!bundle.includes('.command('), '客户端不得执行会话命令（开关已删除）');
  assert.ok(!bundle.includes(`'${PROJECTION_KEY}'`), '客户端不得再读会话投影');
  assert.ok(bundle.includes('agent-notes/status'), '看板判据必须来自 status 端点');
});

test('客户端 bundle：看板同时接入 dsh-better-sidebar 的右侧栏', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');

  /* 两个宿主并存：DSH 内置的 conversation.view，以及第三方插件
     dsh-better-sidebar 提供的 ctx.betterSidebar。 */
  assert.ok(bundle.includes('betterSidebar'), '必须通过 ctx.betterSidebar 接入右侧栏');
  assert.ok(bundle.includes('registerTab'), '必须调用 registerTab 注册 tab 类型');

  /* 服务是**可选**依赖：没装 dsh-better-sidebar 时笔记功能必须照常可用。
     所以只能用 ctx.inject 等待，绝不能写进插件级 inject 数组 ——
     那会让整个插件在缺该服务时根本不加载。 */
  assert.match(
    bundle,
    /inject\(\s*\[\s*['"]betterSidebar['"]\s*\]/,
    '必须用 ctx.inject 把 betterSidebar 当可选依赖等待'
  );
  const pluginInject = /inject:\s*\[([^\]]*)\]/.exec(bundle);
  assert.ok(pluginInject !== null, '应能读到插件级 inject 声明');
  assert.ok(
    !pluginInject[1].includes('betterSidebar'),
    'betterSidebar 不得进插件级 inject —— 缺该服务时整个插件会不加载'
  );

  /* 两个宿主各有独立的状态记账：一个就绪、另一个没就绪时不能互相覆盖，
     否则表现为 tab 时有时无。
     不能只断言字符串存在 —— 那样把两个宿主都指向同一个状态也能通过（实测：
     注入 `name = 'slots'` 让两者共用状态，光靠 includes 一条都没红）。
     所以直接**执行** syncHost，观察它是否真的按宿主分开记账。 */
  /* bundle 是客户端模块，外面包着 window.__ModuleLoader__.load({id, factory})。
     hosts/syncHost 都在闭包里、工厂只 return {name, inject, apply}，
     所以只能走真实路径：调 apply，喂假的 ctx/slots，观察注册与注销行为。
     这比断言字符串强得多 —— 注入「两个宿主共用状态」时它会真的红。 */
  let captured = null;
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { captured = entry.factory; } }
  };
  const factoryFn = new Function('window', 'document', 'module', 'exports', 'require', bundle);
  factoryFn(fakeWindow, { createElement: () => null, documentElement: {} }, {}, {}, (name) => {
    if (name === 'react') {
      return {
        createElement: () => null,
        useState: () => [null, () => {}],
        useEffect: () => {},
        useRef: () => ({ current: null }),
        useMemo: (fn) => fn(),
        useSyncExternalStore: (sub, get) => get()
      };
    }
    return {};
  });
  assert.ok(captured !== null, '应能捕获到客户端模块工厂');
  const mod = captured(() => ({}));
  assert.equal(typeof mod.apply, 'function', '工厂应返回 apply');

  /* 记录两个宿主各自的注册/注销。slots 宿主通过 slots.inject 回调提供座位，
     better-sidebar 宿主通过 ctx.inject(['betterSidebar']) 提供。 */
  const seatRegistrations = [];
  const fakeSlots = {
    inject(name, cb) {
      if (name === 'conversation.view') cb();
      return () => {};
    },
    register(options, component) {
      seatRegistrations.push(options.id);
      let disposed = false;
      return () => { disposed = true; };
    }
  };
  const sidebarRegistrations = [];
  const fakeSidebar = {
    registerTab(descriptor) {
      sidebarRegistrations.push(descriptor.id);
      return () => { sidebarRegistrations.disposed = true; };
    }
  };
  const fakeCtx = {
    inject(deps, cb) {
      /* 只模拟 betterSidebar 就绪；其它依赖一律不回调（模拟缺服务）。 */
      if (Array.isArray(deps) && deps.includes('betterSidebar')) cb({ betterSidebar: fakeSidebar, effect: (fn) => { fn(); } });
      return () => {};
    },
    effect() {},
    get() { return undefined; }
  };

  mod.apply(fakeCtx);
  /* 开关默认关闭：两侧都不该注册任何 tab。 */
  assert.equal(seatRegistrations.length, 0, '开关关闭时不应注册 conversation.view tab');
  assert.equal(sidebarRegistrations.length, 0, '开关关闭时不应注册侧边栏 tab');

  /* 再单独验证 syncHost 的分宿主记账 —— 从源码里取出来执行。
     为什么不从 bundle 拿：它被闭包包住，工厂只 return {name, inject, apply}。
     从 src 取能直接观察状态机，且不污染生产代码表面。 */
  const src = readFileSync(join(ROOT, 'src', 'client.js'), 'utf8');
  const start = src.indexOf('var hosts = {');
  const end = src.indexOf('/* 看板可用性的判据来源');
  assert.ok(end > start, '常量区必须还在 hosts 之后（它标记这个块的边界）');
  assert.ok(start > 0 && end > start, '应能从源码定位 hosts 与 syncHost');
  const block = src.slice(start, end);
  const build = new Function(`${block}; return { hosts, syncHost, syncBoardTab };`);
  const { hosts, syncHost, syncBoardTab } = build();

  /* slots 就绪、sidebar 未就绪：开。 */
  let slotsOn = 0;
  hosts.slots.register = () => { slotsOn += 1; return () => { slotsOn -= 1; }; };
  hosts.sidebar.register = null;
  syncBoardTab(true);
  assert.equal(slotsOn, 1, 'slots 就绪时应注册');
  assert.equal(hosts.sidebar.enabled, true, 'sidebar 未就绪时应记住意图，不能丢');
  assert.equal(hosts.slots.enabled, true, 'slots 状态不得被 sidebar 覆盖');

  /* 关：slots 注销，sidebar 只改意图。 */
  syncBoardTab(false);
  assert.equal(slotsOn, 0, '关闭后 slots 应注销');
  assert.equal(hosts.sidebar.enabled, false, 'sidebar 应记住关闭意图');
  assert.equal(hosts.slots.enabled, false, '两个宿主各自记账，都要变成 false');

  /* 补一次：sidebar 后来就绪，应立刻按记住的意图注册。 */
  let sidebarOn = 0;
  hosts.sidebar.register = () => { sidebarOn += 1; return () => { sidebarOn -= 1; }; };
  syncHost('sidebar', true);
  assert.equal(sidebarOn, 1, 'sidebar 就绪后应按意图注册');
  assert.equal(slotsOn, 0, 'sidebar 注册不得顺带把 slots 也打开 —— 两者独立');
  /* 侧边栏 tab 用单实例：重复打开聚焦已有的，不开一堆。 */
  assert.match(bundle, /single:\s*true/, '侧边栏 tab 应声明 single: true');
});

test('客户端 bundle：看板要认两种宿主的会话字段', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');
  /* 两个宿主传的会话信息形状不同：
       - conversation.view：顶层 sessionId
       - better-sidebar 的 TabComponentProps：scope.sessionId
     只认前者时，侧边栏里 iframe 的 src 会变成 `?session=`（空串），
     路由按设计回 409，表现为整块空白。这类问题在单测里看不出、
     在浏览器里也容易被当成「没数据」，所以钉死两种来源都要读。 */
  assert.match(bundle, /props\.sessionId/, '必须读顶层 sessionId（内置槽位）');
  assert.match(bundle, /props\.scope/, '必须读 scope（better-sidebar）');
  assert.match(bundle, /scope\.sessionId/, '必须从 scope 里取 sessionId');
});

test('侧边栏宿主：component 必须把宿主 props 转交给看板，iframe src 带真实会话 id', async () => {
  /* 这条测试的存在理由（实测踩过）：
     上一版把 descriptor 写成 `component: function () { return h(Board, null); }`
     —— 零参函数，宿主传进来的 {scope, tab, …} 整个被丢掉。而 better-sidebar
     是用 `createElement(descriptor.component, {ctx, store, scope, tab, visible, …})`
     渲染的，会话 id 只在 scope 上。结果：侧边栏里 iframe 拼出 `?session=` 空串，
     路由按设计回 409 `no notes root resolvable for this session`，整块空白。

     为什么旧测试没拦住：它断言的是「代码里出现了 scope.sessionId 这段字符串」。
     那句话确实在，但值根本传不到 —— 字符串断言对「props 被丢掉」完全免疫。
     所以这里必须**真的调用 component**，喂一个只带 scope 的 props（模拟侧边栏），
     再看最终 iframe 的 src。 */
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8');

  let captured = null;
  const fakeWindow = {
    __ModuleLoader__: { load: (entry) => { captured = entry.factory; } }
  };
  /* 记录 createElement 收到的树，用来找 iframe 的 src。
     **函数型组件必须就地展开**：`h(AgentNotesBoard, props)` 只是构造一个元素，
     不展开的话永远看不到 AgentNotesBoard 内部渲染出的 iframe —— 而
     「props 有没有传到 AgentNotesBoard」正是本测试要验的东西。
     这也顺带证明 descriptor.component 返回的元素确实携带了 props。 */
  const created = [];
  const reactStub = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type(props);
      const node = { type, props: props ?? {}, children };
      created.push(node);
      return node;
    },
    useState: (initial) => [initial, () => {}],
    /* 必须真的执行：开关靠 useEffect 把「已开启」这个事实推给 syncBoardTab，
       不执行就等于开关永远没打开，测试会以「没注册」的方式假绿。 */
    useEffect: (fn) => { fn(); },
    useRef: () => ({ current: null }),
    useMemo: (fn) => fn(),
    useSyncExternalStore: (sub, get) => get()
  };
  /* fetch 用形参遮蔽全局：闸门问的是 `agent-notes/status`，测试里不该真发请求
     （那会把用例变成依赖网络的假红）。 */
  const fetchStub = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ available: true }) });
  const factoryFn = new Function('window', 'document', 'module', 'exports', 'require', 'fetch', 'setTimeout', 'clearTimeout', bundle);
  factoryFn(fakeWindow, { createElement: () => null, documentElement: {} }, {}, {}, (name) => {
    if (name === 'react') return reactStub;
    return {};
  }, fetchStub, () => 1, () => {});
  assert.ok(captured !== null, '应能捕获到客户端模块工厂');

  let descriptor = null;
  const fakeSidebar = {
    registerTab(d) {
      descriptor = d;
      return () => {};
    }
  };
  /* 走真实路径驱动闸门：apply 把闸门组件注册进 conversation.input.left，
     这里捕获它并渲染一次 —— 它的 useEffect 会问 status，回 available:true
     后调 syncBoardTab(true) → hosts.sidebar.register() → registerTab。
     这样验的是模块自己那份 hosts，不是另建的一份。 */
  let gateComponent = null;
  const fakeSlots = {
    inject(name, cb) { if (name === 'conversation.input.left') cb(); return () => {}; },
    register(options, component) {
      if (options?.name === 'conversation.input.left') gateComponent = component;
      return () => {};
    }
  };
  /* 实例化模块：require 必须真的给回 React 桩，否则闭包里的 React 是空对象，
     组件一渲染就抛 "useState is not a function"。 */
  const mod = captured((name) => (name === 'react' ? reactStub : {}));
  const fakeCtx = {
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('betterSidebar')) {
        cb({ betterSidebar: fakeSidebar, effect: (fn) => { fn(); } });
      }
      return () => {};
    },
    effect() {},
    get() { return undefined; }
  };
  /* apply 需要 slots 服务；没有就什么都不注册，所以这里给一个。 */
  mod.apply({
    ...fakeCtx,
    get(name) { return name === 'slots' ? fakeSlots : undefined; }
  });
  assert.equal(typeof gateComponent, 'function', '闸门组件应已注册进输入框工具行');

  /* 渲染闸门并等异步判定跑完（fetch → json → then → syncBoardTab）。 */
  created.length = 0;
  gateComponent({ sessionId: 'sess-sidebar-42' });
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  assert.ok(descriptor !== null, 'status 说可用后应真的调用 registerTab');
  assert.equal(typeof descriptor.component, 'function', 'descriptor.component 必须是可调用函数');

  /* 核心断言：模拟侧边栏宿主渲染 —— 传的 props 只有 scope.sessionId。 */
  created.length = 0;
  descriptor.component({
    ctx: fakeCtx,
    store: {},
    scope: { sessionId: 'sess-sidebar-42' },
    tab: { id: 'agent-notes-board', type: 'agent-notes-board' },
    visible: true
  });
  const frame = created.find((node) => node.type === 'iframe');
  assert.ok(frame !== undefined, 'component 应渲染出 iframe');
  assert.match(
    String(frame.props.src),
    /[?&]session=sess-sidebar-42(?:&|$)/,
    `iframe src 必须带上 scope.sessionId（实际 ${frame.props.src}）—— `
    + '丢掉 props 时这里会是 ?session= 空串，路由回 409'
  );

  /* cwd 也必须进 src（第二条独立缺陷）：
     DSH 重启后持久化的 tab 会在会话加载完成前请求，服务端那时拿不到
     header.cwd，只能显示「暂时读不到」。宿主的 SessionScope.cwd 是会话列表
     摘要，不依赖服务端加载 —— 前端不把它拼进去，兜底就永远用不上。
     实测踩过：服务端兜底写好了、前端没接线，症状与没修一样。 */
  created.length = 0;
  descriptor.component({
    ctx: fakeCtx,
    store: {},
    scope: { sessionId: 'sess-sidebar-42', cwd: 'D:/work/demo' },
    tab: { id: 'agent-notes-board', type: 'agent-notes-board' },
    visible: true
  });
  const frameWithCwd = created.find((node) => node.type === 'iframe');
  assert.ok(frameWithCwd !== undefined, '带 cwd 时也应渲染出 iframe');
  assert.match(
    String(frameWithCwd.props.src),
    /[?&]cwd=D%3A%2Fwork%2Fdemo(?:&|$)/,
    `iframe src 必须带上 scope.cwd 且做 URL 编码（实际 ${frameWithCwd.props.src}）—— `
    + '不带它，会话未加载时看板只能显示「暂时读不到」'
  );

  /* scope 没给 cwd 时不能凭空造一个，否则等于猜仓库。 */
  created.length = 0;
  descriptor.component({
    ctx: fakeCtx,
    store: {},
    scope: { sessionId: 'sess-sidebar-42' },
    tab: { id: 'agent-notes-board', type: 'agent-notes-board' },
    visible: true
  });
  const frameNoCwd = created.find((node) => node.type === 'iframe');
  assert.ok(!String(frameNoCwd.props.src).includes('cwd='), 'scope 没有 cwd 时不得凭空拼一个');
});

test('投影：reset --global 不清本会话覆盖', () => {
  const opening = applyProjection(emptyProjectionState(), runEvent('off', 1));
  const reset = applyProjection(opening, runEvent('reset --global', 2));
  assert.notEqual(reset, opening);
  assert.equal(reset.enabled, false);
});

test('投影：命令不接受的参数不改变本会话或全局状态', () => {
  const opening = applyProjection(emptyProjectionState(), runEvent('on', 1));
  for (const raw of ['off --yes', 'reset bad', 'reset --global --global', 'on --GLOBAL', 'off --global extra']) {
    assert.equal(parseSwitchArg(raw), undefined, raw);
    assert.equal(isGlobalSwitch(raw), false, raw);
    assert.equal(applyProjection(opening, runEvent(raw, 2)), opening, raw);
  }
});
