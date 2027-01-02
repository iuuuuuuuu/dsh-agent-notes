/**
 * `/agent-notes` 斜杠命令：开关、状态、门禁、脚手架。
 *
 * 命令直接对 UI 返回文本，**不发给模型**（DSH 的 CommandResult 语义），
 * 所以开关操作零 token 成本。
 *
 * 语法（与 /goal 的手感对齐）：
 *   /agent-notes                     查看状态
 *   /agent-notes on | off            本会话开关（持久化，重载后保持）
 *   /agent-notes on --global         全局默认（影响所有未覆盖的会话）
 *   /agent-notes off --global
 *   /agent-notes reset               清除本会话覆盖，回到全局默认
 *   /agent-notes gate [tree|format|archived]   跑真门禁
 *   /agent-notes init                在仓库里建出笔记树骨架
 *   /agent-notes sync-skill [--yes]  同步项目副本（--yes 才落盘）
 */

import { syncProjectSkillCopy } from './project-skill.js';
import { resolveTargetCwd } from './target.js';

/** 用法文本，出错时原样返回。 */
const USAGE = [
  '用法: /agent-notes [help|status|on|off|reset|gate|init|sync-skill|check-update]',
  '  on / off         始终开启或关闭本会话规范提醒（持久化）',
  '  reset            清除会话覆盖；on/off/reset 加 --global 改全局默认',
  '  status           当前模式与笔记树；看板按项目独立显示',
  '  check-update     联网检查内置技能，只检查不写入',
  '  gate [name]      跑真门禁（tree / format / archived，缺省全跑）',
  '  init             在当前仓库建出 .agents/notes 骨架',
  '  sync-skill       检查项目副本是否落后（加 --yes 才落盘）'
].join('\n');

function describeUpdate(result) {
  const version = result.version ? ` v${result.version}` : '';
  switch (result.status) {
    case 'checking': return '正在检查';
    case 'disabled': return '未自动检查，可用 /agent-notes check-update';
    case 'current': return `已是最新${version}`;
    case 'available': return `可更新${version}（${result.files} 个文件，未写入）`;
    case 'updated': return `已更新${version}（${result.files} 个文件）${result.warning ? '，未能清理临时备份' : ''}`;
    default: return result.reason === 'rollback-failed'
      ? '恢复未完成，请核对技能目录旁的 .an-skill-update-* 备份'
      : `检查失败或未完成更新（${result.reason}）`;
  }
}

/**
 * 把开关状态渲染成人类可读文本。
 *
 * @param {{ state: any, notes: any, agent: any, fallbackEnabled: boolean, target: any }} deps 依赖。
 * @returns {string} 状态文本。
 */
function renderStatus({ state, notes, agent, fallbackEnabled, target, config, updates, describe }) {
  const sessionId = state.sessionId(agent);
  const global = state.global();
  const session = state.session(agent);
  const effective = state.effective(agent, fallbackEnabled);
  const tree = target.ok ? notes.inspect(target.cwd) : undefined;

  const lines = [
    `决策笔记: ${effective ? '开' : '关'}`,
    `  全局默认: ${global === undefined ? `未设置（插件默认 ${fallbackEnabled ? '开' : '关'}）` : global ? '开' : '关'}`,
    `  本会话  : ${session === undefined ? '未覆盖（跟随全局）' : session ? '开' : '关'}${sessionId === undefined ? '  [无会话 id]' : ''}`
  ];
  if (describe) {
    const { mode, policy } = describe(agent, target);
    const label = { full: '项目规范', guide: '简短引导（未发现项目笔记或技能）', off: '不注入' };
    lines.push(`  规范模式: ${mode} · ${label[policy]}${config.injectPolicy ? '' : '（injectPolicy 已禁用）'}`);
  }
  let summary = target.detail;
  if (tree) {
    const counts = Object.entries(tree.counts).map(([k, v]) => `${k} ${v}`).join('、');
    summary = tree.exists ? `${tree.root}（${counts || '空'}）` : `未建立 — ${tree.root}`;
  }
  lines.push(`  笔记树  : ${summary}`);
  if (updates) lines.push(`  内置技能自动更新：${config.autoUpdate ? '开' : '关'}；${describeUpdate(updates.last())}`);
  lines.push(`  状态文件: ${state.file}`);
  lines.push('  帮助：/agent-notes help；看板按项目独立显示。');
  return lines.join('\n');
}

/**
 * 跑门禁并渲染结果。
 *
 * 关键：**以子进程退出码为准**。输出里的 "ok" 不作为通过依据；失败时把
 * 子进程 stderr 原文附上，让用户能自己核对而不是听汇报。
 *
 * @param {{ notes: any, target: any, signal?: AbortSignal }} deps 依赖。
 * @param {string | undefined} gateName 门禁名，缺省全跑。
 * @returns {Promise<{ kind: 'success'|'error', text: string }>} 命令结果。
 */
async function renderGate({ notes, target, signal }, gateName) {
  if (gateName !== undefined && !['tree', 'format', 'archived'].includes(gateName)) {
    return { kind: 'error', text: `未知门禁 "${gateName}"。\n${USAGE}` };
  }

  if (!target.ok) return { kind: 'error', text: target.detail };
  const options = { cwd: target.cwd, signal };
  const results = gateName === undefined
    ? (await notes.runAll(options)).results
    : [await notes.runGate(gateName, options)];

  const passed = results.length > 0 && results.every((entry) => entry.passed);
  const body = results.map((entry) => {
    const head = `[${entry.passed ? 'PASS' : 'FAIL'}] ${entry.gate} (exit=${entry.exitCode ?? 'null'})`;
    const text = [entry.stdout, entry.stderr]
      .filter((part) => typeof part === 'string' && part.trim() !== '')
      .join('\n')
      .trim();
    const reason = entry.reason ? `  ${entry.reason}` : '';
    return text === '' ? `${head}${reason}` : `${head}${reason}\n${text}`;
  }).join('\n\n');

  return {
    kind: passed ? 'success' : 'error',
    text: `决策笔记门禁（${results.length} 条）:\n${body}`
  };
}

/** 每次只生成一次计划。预览、实际写入、保留的本地修改分别列出。 */
function renderSync(cwd, dryRun, onSkillSynced) {
  const result = syncProjectSkillCopy(cwd, { dryRun });
  if (!result.present) {
    return { kind: 'success', text: '本项目没有决策笔记技能副本，无需同步。' };
  }
  const lines = [`项目副本：${result.projectDir}`];
  if (result.written.length) {
    lines.push(`${dryRun ? '预览（未写入）' : '已写入'}：${result.written.length} 个文件`,
      ...result.written.map(rel => `  ${rel}`));
    if (dryRun) lines.push('确认后执行：/agent-notes sync-skill --yes');
    else {
      const failed = onSkillSynced?.(cwd, result.protected);
      if (failed) lines.push(`${failed} 个会话的副本提示未能刷新，请重新打开会话核对。`);
    }
  } else if (!result.protected.length) {
    lines.push('项目副本与配套版本一致，无需同步。');
  }
  if (result.protected.length) {
    lines.push(`跳过并保留可能的本地修改，请手动核对（${result.protected.length} 个）：`,
      ...result.protected.map(rel => `  ${rel}`));
  }
  if (result.kept.length) lines.push(`另有 ${result.kept.length} 个项目自有文件，保留不变。`);
  return { kind: 'success', text: lines.join('\n') };
}

/**
 * 注册 `/agent-notes` 命令。
 *
 * @param {any} ctx Cordis 上下文。
 * @param {{ state: any, notes: any, effective: Function, config: any, onSkillSynced?: Function }} deps 依赖。
 */
export function registerCommands(ctx, { state, notes, effective, config, updates, describe, onSkillSynced }) {
  if (config.registerCommands === false) return;

  ctx.inject(['commands'], (subCtx) => {
    const runtime = subCtx.commands;
    if (runtime === undefined || typeof runtime.register !== 'function') return;

    subCtx.effect(() => runtime.register({
      name: 'agent-notes',
      description: '决策笔记开关与门禁：本会话/全局开关、跑校验、建笔记树',
      input: { hint: 'help|on|off|reset|status|gate|init|sync-skill|check-update [--global|--yes]' },

      /**
       * @param {any} invocation 命令调用信息。
       * @returns {Promise<{ kind: 'success'|'error', text: string }>} 结果。
       */
      async handler(invocation) {
        const raw = String(invocation.rawInput ?? '').trim();
        const agent = invocation.agent;
        const target = () => resolveTargetCwd(ctx, invocation);
        const parts = raw === '' ? [] : raw.split(/\s+/);
        const action = (parts[0] ?? 'status').toLowerCase();
        const globalFlag = parts.includes('--global');
        const toggles = ['on', 'off', 'reset'].includes(action);
        const allowed = toggles ? ['--global'] : action === 'sync-skill' ? ['--yes'] : [];
        if (parts.length > 2 || (parts.length === 2 && action !== 'gate' && !allowed.includes(parts[1]))
            || (action === 'gate' && parts[1]?.startsWith('--'))) {
          return { kind: 'error', text: `参数组合无效。\n${USAGE}` };
        }
        const fallbackEnabled = config.enabled === true;

        try {
          switch (action) {
            case 'help': return { kind: 'success', text: USAGE };
            case 'status': {
              return { kind: 'success', text: renderStatus({ state, notes, agent, fallbackEnabled, target: target(), config, updates, describe }) };
            }

            case 'check-update': {
              if (!updates) return { kind: 'error', text: '未配置内置技能更新服务。' };
              const result = await updates.check();
              return { kind: result.status === 'failed' ? 'error' : 'success', text: `内置技能：${describeUpdate(result)}` };
            }

            case 'on':
            case 'off': {
              const value = action === 'on';
              if (globalFlag) {
                const changed = state.setGlobal(value);
                const sessionNote = state.session(agent) === undefined
                  ? '本会话跟随该默认'
                  : '本会话已有独立覆盖，不受影响';
                return {
                  kind: 'success',
                  text: `全局默认已设为「${value ? '开' : '关'}」${changed ? '' : '（原本就是该值）'}。影响所有未单独覆盖的会话；${sessionNote}。`
                };
              }
              const changed = state.setSession(agent, value);
              return {
                kind: 'success',
                text: `本会话决策笔记规范提醒已设「${value ? '开' : '关'}」${changed ? '' : '（原本就是该值）'}，已持久化，重载后保持。`
              };
            }

            case 'reset': {
              if (globalFlag) {
                state.setGlobal(undefined);
                return { kind: 'success', text: `全局默认已恢复插件配置（${config.mode ?? (fallbackEnabled ? 'always' : 'off')}），独立会话覆盖保留。` };
              }
              const changed = state.setSession(agent, null);
              return {
                kind: 'success',
                text: changed
                  ? `已清除本会话覆盖，现跟随全局默认（${state.effective(agent, fallbackEnabled) ? '开' : '关'}）。`
                  : '本会话本来就没有覆盖，无需清除。'
              };
            }

            case 'gate': {
              const gateName = parts[1] !== undefined && !parts[1].startsWith('--') ? parts[1].toLowerCase() : undefined;
              return await renderGate({ notes, target: target(), signal: invocation.signal }, gateName);
            }

            case 'init': {
              const location = target();
              if (!location.ok) return { kind: 'error', text: location.detail };
              const created = notes.scaffold({ cwd: location.cwd });
              return {
                kind: 'success',
                text: `已建出笔记树骨架:\n${created.created.map((dir) => `  ${dir}`).join('\n')}\n\n空目录不会激活看板。按 agent-notes 技能写首篇，门禁用 /agent-notes gate 跑。`
              };
            }

            case 'sync-skill': {
              const location = target();
              if (!location.ok) return { kind: 'error', text: location.detail };
              return renderSync(location.cwd, !parts.includes('--yes'), onSkillSynced);
            }

            default:
              return { kind: 'error', text: `未知参数 "${action}"。\n${USAGE}` };
          }
        } catch (error) {
          return { kind: 'error', text: `执行失败: ${String(error?.message ?? error)}` };
        }
      }
    }), 'agent-notes.command()');
  });
}
