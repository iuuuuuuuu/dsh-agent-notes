/** 一份会话判据同时服务命令、状态工具和实际挂载。 */
import { basename, resolve } from 'node:path';
import { within } from './source-path.js';
import { resolveTargetCwd } from './target.js';
import { buildPolicyText } from './policy.js';
import { buildVersionChangeHint, buildVersionLabel, readPluginVersion } from './version-notice.js';
import {
  buildDriftHint, inspectProjectSkillCopy, projectSkillPaths, projectUsesNotes, REQUIRED_MARKER
} from './project-skill.js';
import { mountQueries } from './query-tools.js';
import { remind } from './reminders.js';

export function configuredMode(config) {
  if (['auto', 'always', 'off'].includes(config.mode)) return config.mode;
  return typeof config.enabled === 'boolean' ? (config.enabled ? 'always' : 'off') : 'auto';
}

export function createSessionPolicy(ctx, { state, notes, config }) {
  return (agent, target = resolveTargetCwd(ctx, { agent })) => {
    const override = state.session(agent) ?? state.global();
    const mode = override === undefined ? config.mode : override ? 'always' : 'off';
    const active = mode === 'always' || (mode === 'auto' && target.ok
      && projectUsesNotes(target.cwd, () => [notes.root(target.cwd)]));
    const policy = !config.injectPolicy || mode === 'off' ? 'off' : active ? 'full' : 'guide';
    return { mode, policy, active };
  };
}

function mountPolicy(runtime, agent, level, cwd, { state, config }) {
  if (!runtime?.section || level === 'off') return;
  let drift;
  if (cwd && level === 'full') {
    try { drift = buildDriftHint(inspectProjectSkillCopy(cwd), config.registerCommands); }
    catch { drift = undefined; } // 项目副本不可读不能阻止规范生效。
  }
  const current = readPluginVersion();
  const lastSeen = state.pluginVersion();
  const label = buildVersionLabel({ current, lastSeen });
  const hint = buildVersionChangeHint({
    current, lastSeen, changelogPath: 'CHANGELOG.md', registerCommands: config.registerCommands
  });
  const register = driftHint => runtime.section({
    name: `agent-notes:policy:${agent.id}`,
    order: runtime.getSectionOrder?.('AGENT_NOTES_POLICY') ?? 0,
    interpolate: false,
    text: buildPolicyText(driftHint, label, hint, {
      guide: level === 'guide', worker: agent.session?.header?.origin === 'subagent',
      autoUpdate: config.autoUpdate, registerTools: config.registerTools, registerCommands: config.registerCommands
    })
  });
  const policy = {
    dispose: register(drift),
    updateDrift(next) {
      if (next === drift) return;
      // 先注册替代段再撤下原段，沿用本次挂载的版本提示。
      const previous = policy.dispose;
      policy.dispose = register(next);
      drift = next;
      previous?.();
    }
  };
  // 先成功注册再记版本。更新版本不通知开关订阅者，防止递归挂载。
  try { state.setPluginVersion(current); }
  catch { return policy; } // 只读部署仍提供规范，下次恢复可写时再记版本。
  return policy;
}

// 以宿主实际写入的路径为准；补丁的 affectedPaths 同时覆盖移动前后及删除的路径。
function changedMarkdown(exec, value, cwd) {
  const paths = exec.name === 'apply_patch' ? value?.affectedPaths : [value?.path ?? exec.arguments?.file_path];
  if (!cwd || !Array.isArray(paths)) return [];
  return paths.filter(path => typeof path === 'string' && path.endsWith('.md')).map(path => resolve(cwd, path));
}

export function installSessions(ctx, deps) {
  const live = new Map();
  ctx.inject(['agents'], scope => {
    function clear(entry) {
      entry.reads = undefined;
      entry.policy?.dispose?.();
      entry.policy = undefined;
      entry.release?.();
      entry.release = undefined;
    }
    function remove(id) {
      const entry = live.get(id);
      if (!entry) return;
      live.delete(id);
      clear(entry);
    }
    function refresh(entry, resetReads = false) {
      if (!entry) return;
      if (resetReads) entry.reads = undefined;
      const { agent } = entry;
      const target = resolveTargetCwd(ctx, { agent });
      const { mode, policy, active } = deps.describe(agent, target);
      const cwd = target.ok ? target.cwd : undefined;
      const repoRoot = cwd && mode !== 'off' ? deps.notes.repoRoot(cwd) : undefined;
      const root = repoRoot && deps.notes.root(cwd);
      const scoped = agent.ctx;
      const wantTools = active && !!cwd && deps.config.registerTools;
      const tools = wantTools && (scoped?.get ? scoped.get('tools') : scoped?.tools);
      if (entry.level === policy && entry.cwd === cwd && entry.wantTools === wantTools
          && entry.root === root && entry.repoRoot === repoRoot
          && (!tools?.register || entry.release)) return;
      clear(entry);
      entry.cwd = cwd;
      entry.root = root;
      entry.repoRoot = repoRoot;
      entry.level = policy;
      entry.wantTools = wantTools;
      const prompt = scoped?.get ? scoped.get('systemPrompt') : scoped?.systemPrompt;
      entry.policy = mountPolicy(prompt, agent, policy, cwd, deps);
      if (tools?.register) entry.release = mountQueries(ctx, entry, tools, deps);
    }
    function add(agent) {
      if (!agent?.id || live.get(agent.id)?.agent === agent) return;
      remove(agent.id);
      const entry = { agent, seen: new Set() };
      live.set(agent.id, entry);
      refresh(entry);
    }
    for (const agent of scope.agents.list?.() ?? []) add(agent);
    scope.on('agent/created', ({ agent }) => add(agent));
    scope.on('agent/disposed', ({ agent }) => remove(agent.id));
    scope.on('agent/inbox/inserted', ({ agent, message }) => {
      if (message?.source?.kind === 'user') refresh(live.get(agent.id), true);
    });
    scope.on('session/event', (session, event) => {
      if (event.type === 'workspace-root/change') refresh(live.get(session.id));
      if (event.type === 'turn/start') {
        const entry = live.get(session.id);
        if (entry) entry.reads = undefined;
      }
    });
    scope.on('worktree/session-changed', session => refresh(live.get(session.id)));
    scope.on('tools/result', (exec, result) => {
      const entry = live.get(exec.agent?.id);
      if (!entry || entry.agent !== exec.agent || result?.isError !== false || exec.host) return;
      if (['write', 'edit', 'apply_patch'].includes(exec.name)) {
        const paths = changedMarkdown(exec, result.value, entry.cwd);
        if (!paths.length) return;
        const markers = new Set(paths.filter(path => basename(path) === REQUIRED_MARKER));
        // 同一工作树的不同子目录可以共用笔记根；不要为普通编辑重扫所有活跃项目。
        for (const peer of live.values()) {
          if (!peer.root) continue;
          const notesChanged = paths.some(path => within(peer.root, path));
          const skillChanged = markers.size > 0
            && projectSkillPaths(peer.cwd, peer.repoRoot).some(path => markers.has(path));
          if (notesChanged || skillChanged) refresh(peer, notesChanged);
        }
      } else if (exec.name === 'read' && deps.config.reminders) {
        const file = result.value?.path ?? exec.arguments?.file_path;
        remind(ctx, entry, file);
      }
    });
    scope.effect(() => {
      const stop = deps.state.onChange(sessionIds => {
        if (Array.isArray(sessionIds)) {
          for (const id of sessionIds) refresh(live.get(id));
        } else {
          for (const entry of live.values()) refresh(entry);
        }
      });
      return () => {
        stop();
        for (const id of live.keys()) remove(id);
      };
    }, 'agent-notes.sessions()');
  });

  // 同步成功后只剩保留的分叉，不必为每个会话重读一遍副本或重挂查询工具。
  return (cwd, protectedFiles) => {
    if (!deps.config.injectPolicy || !live.size) return;
    const repoRoot = deps.notes.repoRoot(cwd);
    const drift = buildDriftHint({
      present: true, behind: protectedFiles.length > 0,
      changed: protectedFiles, missing: [], protected: protectedFiles
    }, deps.config.registerCommands);
    let failed = 0;
    for (const entry of live.values()) {
      if (entry.repoRoot !== repoRoot || entry.level !== 'full' || !entry.policy) continue;
      try { entry.policy.updateDrift(drift); }
      catch { failed++; } // 同步已落盘，单个会话刷新失败不能阻止其他会话更新。
    }
    return failed;
  };
}
