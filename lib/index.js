/**
 * dsh-agent-notes — 决策笔记（Agent Notes）作为 DSH 插件。
 *
 * 设计约束（实测得出，不是猜测）：
 *   profile 的 node_modules 里 @deepseek-ai 只解析到 cosmokit/schemastery，
 *   所以本包不依赖任何宿主包。宿主 API 按鸭子类型使用，缺失时降级。
 *
 * 本模块只负责组装；具体职责分在：
 *   lib/notes.js     —— 笔记树探测、门禁执行、归档
 *   lib/state.js     —— 全局默认 + 会话覆盖的持久化开关状态
 *   lib/skill.js     —— agent-notes 技能 provider（vendored 上游内容）
 *   lib/policy.js    —— 会话级系统提示词注入文本
 *   lib/commands.js  —— /agent-notes 斜杠命令
 *   lib/tools.js     —— 真门禁工具（shell 出 vendored 校验脚本）
 */
import { createNotesService } from './notes.js';
import { createStateStore } from './state.js';
import { createSkillProvider } from './skill.js';
import { scheduleSkillUpdate, updateSkillCopy } from './self-update.js';
import { configuredMode, createSessionPolicy, installSessions } from './sessions.js';
import { projectUsesNotes } from './project-skill.js';
import { registerCommands } from './commands.js';
import { registerTools } from './tools.js';
import { registerProjection, syncMirror } from './projection.js';
import { registerBoardRoutes } from './board-route.js';
import { REMOTE_CWD, resolveTargetCwd } from './target.js';

/** Cordis 插件名。 */
export const name = 'agent-notes';

/**
 * 依赖的服务。
 *
 * 只声明真正必须的：`skills` 用于技能 provider。其余（commands、tools、
 * systemPrompt、agents）通过 ctx.inject 可选获取，缺失时对应能力静默关闭，
 * 这样插件在 headless / minimal 组合里也能加载。
 */
export const inject = ['skills'];

/**
 * 插件配置。
 *
 * @typedef {object} AgentNotesConfig
 * @property {'auto'|'always'|'off'} [mode] 按项目自动识别（默认）、始终开启或关闭。
 * @property {boolean} [enabled]          兼容旧配置，未指定 mode 时生效。
 * @property {boolean} [autoUpdate]       启动时检查并更新内置技能，默认启用。
 * @property {boolean} [reminders]        成功读取关联源码时提供有限的历史线索。
 * @property {boolean} [injectPolicy]     是否注入会话级规范段。
 * @property {boolean} [registerTools]    是否注册门禁工具。
 * @property {boolean} [registerCommands] 是否注册 /agent-notes 命令。
 * @property {string}  [stateFile]        开关状态文件路径（默认 DSH home 下）。
 * @property {string}  [notesRoot]        笔记根覆盖（默认 <cwd>/.agents/notes）。
 */

/**
 * 安装插件。
 *
 * @param {any} ctx Cordis 上下文。
 * @param {AgentNotesConfig} [config] 插件配置。
 */
export function apply(ctx, config = {}) {
  const mode = configuredMode(config);
  const resolved = {
    mode, enabled: mode !== 'off',
    injectPolicy: config.injectPolicy ?? true,
    reminders: config.reminders !== false,
    autoUpdate: config.autoUpdate !== false,
    registerTools: config.registerTools ?? true,
    registerCommands: config.registerCommands ?? true,
    stateFile: config.stateFile,
    notesRoot: config.notesRoot,
    /* 自更新目标目录。测试必须能把它指到沙箱 —— 否则 apply 会去拉真实远端
       并**覆盖真实 skills/agent-notes**。 */
    skillDir: config.skillDir
  };

  const state = createStateStore(ctx, resolved.stateFile);
  const notes = createNotesService(ctx, resolved.notesRoot);

  /* 技能 provider：唯一必需能力，注册失败要响。
     provider 会拿着宿主给的 control，以便技能副本更新后回调 invalidate()
     让宿主丢弃缓存 —— 那是热替换能生效的官方通道。 */
  let provider;
  ctx.skills.registerProvider((control) => {
    provider = createSkillProvider(control);
    return provider;
  });

  // 启动不等网络。版本、清单和文件校验由自动与手动路径共用。
  let lastUpdate = { status: 'checking' };
  const updateOptions = {
    targetDir: resolved.skillDir,
    onResult(result) { lastUpdate = result; }
  };
  scheduleSkillUpdate({
    ...updateOptions,
    enabled: resolved.autoUpdate,
    log: message => ctx.logger?.info?.(message),
    onUpdated: () => provider?.invalidate?.()
  });
  const updates = {
    last: () => lastUpdate,
    check: () => updateSkillCopy({ ...updateOptions, checkOnly: true })
  };

  const effective = agent => state.effective(agent, resolved.enabled);
  const describe = createSessionPolicy(ctx, { state, notes, config: resolved });
  const deps = { state, notes, effective, describe, config: resolved, updates };
  registerCommands(ctx, deps);
  registerTools(ctx, deps);

  // 保留旧投影的覆盖意图；实际状态由会话、配置和项目共同决定。
  registerProjection(ctx, state.file);

  // 全局默认的磁盘镜像：投影的 view 是同步纯函数，读不到插件内存，因此把
  // 全局值镜像出去。state.json 仍是唯一权威，镜像只服务显示。
  // 注意：`on --global` 不改本会话状态，视图靠投影里返回新引用被触发重算。
  syncMirror(state.file, state.global());
  ctx.effect(() => state.onChange(() => syncMirror(state.file, state.global())), 'agent-notes.mirror()');
  ctx.on('workspace/session-deleted', request => {
    state.removeSessions(request?.sessionIds);
  });

  if (resolved.injectPolicy || resolved.registerTools) installSessions(ctx, deps);

  /* 看板的只读 HTTP 通道。笔记内容在磁盘上、随时会被编辑器改动，而会话投影
     的 view 是同步纯函数（读不到文件系统），所以浏览器要看实时内容只能走 HTTP。
     路由是全局的，但笔记根随会话变化，因此按 `?session=` 解析。
     注册与注销都由 registerBoardRoutes 内部的 ctx.inject 生命周期管理。 */
  registerBoardRoutes(ctx, {
    customRoot: !!(resolved.notesRoot?.trim() || process.env.AGENT_NOTE_ROOT?.trim()),
    notesRootFor(sessionId) {
      // 只有会话未加载时才允许客户端目录兜底。远程和失效目录都拒绝。
      if (sessionId === undefined) return undefined;
      const target = resolveTargetCwd(ctx, { agent: { id: sessionId } }, undefined);
      if (!target.ok) return target.pending ? undefined : target.reason === REMOTE_CWD ? [] : null;
      /* 返回**一组**根：笔记常写在某个 git worktree 里，而会话 cwd 可能落在
         另一个工作树上。只看 cwd 会让别处的笔记凭空消失（实测：主仓库零篇、
         wt-port 一篇，看板却显示「还没有 .agents/notes」）。 */
      return notes.roots(target.cwd);
    },
    /**
     * 会话尚未加载时的兜底：用前端带来的会话 cwd 解析。
     *
     * 触发场景（实测）：DSH 重启后，浏览器里持久化的「笔记」tab 会在会话
     * 加载完成前发起请求，`sessions.get(id)` 返回 undefined，看板只能显示
     * 「暂时读不到」。而 cwd 来自宿主的会话列表摘要，不依赖服务端是否已
     * 加载 —— 用它就能直接出数据，用户不需要手动刷新。
     *
     * 注意这不是猜：cwd 是宿主声明的本会话目录（SessionScope.cwd），
     * 与本插件「随便取一个会话的 cwd」那条禁令是两回事。
     */
    notesRootsForCwd(cwd) {
      return notes.roots(cwd);
    },
    /**
     * 看板该不该出现：这个会话的仓库是否真的在用决策笔记。
     *
     * 技能安装和真实笔记任一成立即可显示。笔记根与 /board 共用，
     * 旧式 notes-scripts 项目无需为了看板再复制一份 skill；空目录不算。
     *
     * 为什么由这里算而不是前端：要看磁盘，而浏览器端没有文件系统；
     * 也不能拿「任意一个活跃会话的 cwd」凑数（那会在多项目并行时指向别人的
     * 仓库 —— 本仓库修过的假绿就是这个形状）。
     *
     * @param {{ sessionId?: string, cwd?: string }} input 会话 id 或前端带来的 cwd。
     * @returns {boolean} 看板是否可用。
     */
    notesBoardAvailable(input = {}) {
      let cwd = typeof input.cwd === 'string' ? input.cwd : undefined;
      if (input.sessionId !== undefined) {
        const target = resolveTargetCwd(ctx, { agent: { id: input.sessionId } });
        if (!target.ok && !target.pending) return false;
        if (target.ok) cwd = target.cwd;
      }
      if (typeof cwd !== 'string' || cwd.trim() === '') return false;
      return projectUsesNotes(cwd, notes.roots, { strict: true });
    }
  });
}
