/**
 * `agent-notes` 命令的行为测试。
 *
 * ## 为什么单独测这个文件
 *
 * `lib/commands.js`（229 行）此前**零直接测试覆盖** —— 而它是用户唯一
 * 直接敲的命令入口。`integration.test.mjs` 只验证「注册了一个命令」，
 * 不验证任何分支的行为。
 *
 * 这里的策略：**用真实的 state / notes 服务**，只桩掉 DSH 的 ctx 外壳。
 * 理由是 `createStateStore` / `createNotesService` 都是纯本地逻辑
 * （读写 JSON、spawn 脚本），桩掉它们就等于测了一个假的插件。
 *
 * 每个 case 都断言「返回的 kind 与文案里的事实」，不只看 kind ——
 * 一个永远返回 success 的实现也能通过只看 kind 的断言。
 */
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { registerCommands } from '../lib/commands.js';
import { createStateStore } from '../lib/state.js';
import { createNotesService } from '../lib/notes.js';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * 造一个能承载命令的假 ctx，并返回取到的命令定义。
 *
 * 只桩 DSH 的外壳（inject / effect / commands.register），
 * state 与 notes 用真实实现。
 *
 * @param {{enabled?: boolean, stateFile?: string, notesRoot?: string, noCwd?: boolean, workingDirectory?: any}} [options] 选项。
 * @returns {{handler: (inv: any) => Promise<any>, dir: string, state: any, cleanup: () => void}} 结果。
 */
function mount(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'an-cmd-'));
  const stateFile = options.stateFile ?? join(dir, 'state.json');
  const state = createStateStore({}, stateFile);
  const notes = createNotesService({}, options.notesRoot);

  const registered = [];
  const session = { header: { cwd: options.noCwd ? undefined : dir } };
  const sessions = new Map([['agent-1', session]]);
  const ctx = { get(name) {
    if (name === 'sessions') return sessions;
    if (name === 'workingDirectory') return options.workingDirectory;
    return undefined;
  } };
  ctx.inject = (deps, callback) => {
    /* 插件注入 ['commands']；把假服务给它。
       注意 `effect` 挂在 **subCtx** 上（`subCtx.effect(...)`），
       不是挂在顶层 ctx —— 实测踩过：只给 ctx 挂 effect 会报
       `subCtx.effect is not a function`。 */
    if (deps.includes('commands')) {
      const subCtx = {
        commands: {
          register(definition) {
            registered.push(definition);
            return () => {};
          }
        },
        effect(fn) {
          fn();
          return () => {};
        }
      };
      callback(subCtx);
    }
    return () => {};
  };

  registerCommands(ctx, {
    state,
    notes,
    effective: (agent, fallback) => state.effective(agent, fallback),
    config: { enabled: options.enabled === true, registerCommands: true }
  });

  assert.equal(registered.length, 1, '必须注册一个命令');
  const definition = registered[0];

  return {
    definition,
    handler: (inv) => definition.handler(inv),
    dir,
    state,
    notes,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

/** Agent 只有 id；工作目录由宿主会话服务提供。 */
function invoke(rawInput) {
  return { rawInput, agent: { id: 'agent-1' } };
}

test('commands: 无参数时显示 status，且如实报告当前开关', async () => {
  const box = mount();
  try {
    const result = await box.handler(invoke(''));
    assert.equal(result.kind, 'success', `无参数应显示状态，实际 ${result.kind}: ${result.text}`);
    /* 默认是关 —— 装上插件不该悄悄打开任何会话。 */
    assert.match(result.text, /关/, '默认必须是「关」，这是「装上不改变既有行为」的承诺');
  } finally {
    box.cleanup();
  }
});

test('commands: on / off 会真的改状态并持久化', async () => {
  const box = mount();
  try {
    const on = await box.handler(invoke('on'));
    assert.equal(on.kind, 'success');
    assert.equal(box.state.session(invoke('').agent), true, 'on 之后会话覆盖必须是 true');

    /* 持久化：换一个新的 store 读同一个文件，状态要还在。 */
    const reread = createStateStore({}, join(box.dir, 'state.json'));
    assert.equal(reread.session(invoke('').agent), true, '状态必须落盘，重载后保持');

    const off = await box.handler(invoke('off'));
    assert.equal(off.kind, 'success');
    assert.equal(box.state.session(invoke('').agent), false, 'off 之后会话覆盖必须是 false');
  } finally {
    box.cleanup();
  }
});

test('commands: 重复设置同一值要如实说「原本就是该值」', async () => {
  /* 一个永远返回「已设为开」的实现也能通过 kind 断言。
     这里断言文案里的**事实**：第二次设置必须承认没有变化。 */
  const box = mount();
  try {
    await box.handler(invoke('on'));
    const again = await box.handler(invoke('on'));
    assert.equal(again.kind, 'success');
    assert.match(again.text, /原本就是该值/, `第二次设置必须承认没变化，实际：${again.text}`);
  } finally {
    box.cleanup();
  }
});

test('commands: on --global 改全局默认，且说明本会话是否受影响', async () => {
  const box = mount();
  try {
    /* 先给本会话一个独立覆盖。 */
    await box.handler(invoke('on'));
    const global = await box.handler(invoke('on --global'));
    assert.equal(global.kind, 'success');
    assert.match(global.text, /全局/, '必须说明改的是全局默认');
    assert.match(global.text, /独立覆盖/, '本会话已有覆盖时必须说清它不受影响');

    /* 全局默认确实变了：换一个没有覆盖的 agent 应当跟随它。 */
    const other = { id: 'agent-2', cwd: '' };
    assert.equal(box.state.effective(other, false), true, '未覆盖的会话应跟随全局默认（开）');
  } finally {
    box.cleanup();
  }
});

test('commands: reset 清除本会话覆盖并回到跟随全局', async () => {
  const box = mount();
  try {
    await box.handler(invoke('on'));
    const reset = await box.handler(invoke('reset'));
    assert.equal(reset.kind, 'success');
    /* 无覆盖时 `session()` 返回 undefined（不是 null）—— 实测确认过。
       断言 null 会让这条测试因「类型不对」而红，而那不是缺陷。 */
    assert.equal(box.state.session(invoke('').agent), undefined, 'reset 后不该再有会话覆盖');
    assert.match(reset.text, /跟随全局/, '必须说明现在跟随全局默认');

    /* 再 reset 一次：本来就没有覆盖，要如实说。 */
    const again = await box.handler(invoke('reset'));
    assert.match(again.text, /本来就没有覆盖|无需清除/, `第二次 reset 必须如实说明，实际：${again.text}`);
  } finally {
    box.cleanup();
  }
});

test('commands: 未知参数返回 error 并附用法', async () => {
  const box = mount();
  try {
    const result = await box.handler(invoke('bogus-action'));
    assert.equal(result.kind, 'error', '未知参数必须是 error，不能静默成功');
    assert.match(result.text, /未知参数/, '必须说明是未知参数');
    assert.match(result.text, /bogus-action/, '必须回显用户输入，否则他不知道自己打错了什么');
  } finally {
    box.cleanup();
  }
});

test('commands: sync-skill 在没有会话 cwd 时明确报错', async () => {
  /* 这条分支最容易被写成「静默成功」—— 拿不到 cwd 就什么都不同步，
     然后返回 success。那样用户会以为同步过了。 */
  const box = mount({ noCwd: true });
  try {
    const result = await box.handler(invoke('sync-skill'));
    assert.equal(result.kind, 'error', '没有 cwd 必须报错');
    assert.match(result.text, /工作目录/, '必须说明是拿不到工作目录');
  } finally {
    box.cleanup();
  }
});

test('commands: sync-skill 在项目没有副本时说明「无需同步」而非报错', async () => {
  const box = mount();
  try {
    const result = await box.handler(invoke('sync-skill'));
    assert.equal(result.kind, 'success', '没有副本不是错误');
    assert.match(result.text, /没有.*副本|无需同步/, '必须说明项目里没有这份副本');
  } finally {
    box.cleanup();
  }
});

test('commands: gate 在空笔记树时返回失败而不是假绿', async () => {
  /* 关键断言：没有笔记时门禁必须失败。
     vendored 脚本在空集合上会 exit 0，外壳负责把「没有可验对象」判成失败。 */
  const box = mount();
  try {
    const result = await box.handler(invoke('gate'));
    const text = String(result.text ?? '');
    assert.match(text, /失败|未通过|NO_NOTES/, `空笔记树必须报失败，实际：${text.slice(0, 200)}`);
    assert.doesNotMatch(text, /全部通过|3 条全部/, '空树绝不能报「全部通过」');
  } finally {
    box.cleanup();
  }
});

test('commands: 未定位时状态保留开关信息，门禁和写入均拒绝，不信任 agent.cwd', async t => {
  const box = mount({ noCwd: true });
  t.after(box.cleanup);
  const agent = { id: 'agent-1', cwd: box.dir };
  const status = await box.handler({ agent, rawInput: 'status' });
  assert.match(status.text, /无法确定工作目录/);
  assert.doesNotMatch(status.text, /未建立/);
  for (const rawInput of ['init', 'gate', 'sync-skill --yes']) {
    const result = await box.handler({ agent, rawInput });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /工作目录/);
  }
  assert.equal(existsSync(join(box.dir, '.agents')), false);
});

test('commands: 工作树已删除时不写入旧项目，也不恢复被移除的目录', async t => {
  const box = mount({ workingDirectory: { get: () => join(box.dir, 'removed') } });
  t.after(box.cleanup);
  mkdirSync(join(box.dir, '.git'));
  const result = await box.handler(invoke('init'));
  assert.equal(result.kind, 'error');
  assert.equal(existsSync(join(box.dir, '.agents')), false);
  assert.equal(existsSync(join(box.dir, 'removed')), false);
});

test('commands: 工作树子目录下初始化、状态和副本同步均定位到新根', async t => {
  let cwd;
  const box = mount({ workingDirectory: { get: () => cwd } });
  t.after(box.cleanup);
  const repo = join(box.dir, 'worktree');
  cwd = join(repo, 'src');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(repo, '.git'), 'gitdir: ../.git/worktrees/example\n');
  assert.equal((await box.handler(invoke('init'))).kind, 'success');
  const root = join(repo, '.agents', 'notes');
  assert.ok(existsSync(join(root, 'implemented')));
  assert.ok((await box.handler(invoke('status'))).text.includes(root));
  assert.equal(existsSync(join(cwd, '.agents')), false);
  assert.equal(existsSync(join(box.dir, '.agents')), false);

  const skill = join(repo, '.agents', 'skills', 'agent-notes');
  mkdirSync(skill, { recursive: true });
  const local = readFileSync(join(PACKAGE_ROOT, 'skills', 'agent-notes', 'SKILL.md'), 'utf8') + '\n本地规则\n';
  writeFileSync(join(skill, 'SKILL.md'), local);
  const missing = join(skill, 'templates', 'proposed.md');
  const preview = await box.handler(invoke('sync-skill'));
  assert.equal(preview.kind, 'success', preview.text);
  assert.match(preview.text, /预览（未写入）/);
  assert.match(preview.text, /跳过.*本地修改/);
  assert.ok(preview.text.includes(skill));
  assert.match(preview.text, /--yes/);
  assert.equal(existsSync(missing), false);
  const applied = await box.handler(invoke('sync-skill --yes'));
  assert.equal(applied.kind, 'success', applied.text);
  assert.match(applied.text, /已写入/);
  assert.match(applied.text, /跳过.*本地修改/);
  assert.ok(existsSync(missing));
  assert.equal(readFileSync(join(skill, 'SKILL.md'), 'utf8'), local);
  const again = await box.handler(invoke('sync-skill'));
  assert.match(again.text, /手动核对/);
  assert.match(again.text, /SKILL\.md/);
  assert.doesNotMatch(again.text, /--yes|已写入|版本一致/);
});

test('commands: 相对笔记根随工作树切换，非 Git 目录以会话目录为准', async t => {
  let cwd;
  const notesRoot = 'docs/decisions';
  const box = mount({ notesRoot, workingDirectory: { get: () => cwd } });
  const original = process.cwd();
  t.after(() => { process.chdir(original); box.cleanup(); });
  process.chdir(box.dir); // 若错误地从宿主初始化，也只能写进本测试的临时目录。

  const repo = join(box.dir, 'repo');
  const other = join(box.dir, '另一工作树');
  const plain = join(box.dir, 'plain');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(other);
  writeFileSync(join(other, '.git'), 'gitdir: ../repo/.git/worktrees/other\n');
  for (const base of [repo, other, plain]) {
    cwd = base === plain ? base : join(base, 'src');
    mkdirSync(cwd, { recursive: true });
    const expected = join(base, notesRoot);
    const init = await box.handler(invoke('init'));
    assert.equal(init.kind, 'success', init.text);
    assert.ok(existsSync(join(expected, 'implemented')));
    assert.ok((await box.handler(invoke('status'))).text.includes(expected));
    assert.deepEqual(box.notes.roots(cwd), [expected]);
    if (base !== cwd) assert.equal(existsSync(join(cwd, notesRoot)), false);
  }
  assert.equal(existsSync(join(box.dir, notesRoot)), false);
});

test('commands: init 建出笔记树骨架', async () => {
  const box = mount();
  try {
    const result = await box.handler(invoke('init'));
    assert.equal(result.kind, 'success');
    assert.match(result.text, /笔记树/, '必须说明建了什么');
    /* 真的落盘了才算 —— 只看文案会被「只打印不建目录」的实现骗过。 */
    assert.ok(existsSync(join(box.dir, '.agents', 'notes', 'implemented')));
    const created = result.text;
    assert.match(created, /implemented|proposed|rejected/, '输出里必须列出建出的目录');
  } finally {
    box.cleanup();
  }
});
