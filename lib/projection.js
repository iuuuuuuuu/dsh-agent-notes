/**
 * 会话投影：把「本会话是否启用笔记规范」变成浏览器可读的状态。
 *
 * 为什么走投影而不是自己写日志：
 *   DSH 给插件写会话记录的公开入口是 `appendPluginRecord`，它由
 *   `@deepseek-ai/dsh-session` 导出 —— 而插件**零 @deepseek-ai 依赖**
 *   （profile 的 node_modules 里根本没有这些包，实测 MODULE_NOT_FOUND）。
 *   退路 `session.append('plugin:…')` 实测会写出 `ignorable=undefined` 的
 *   残废记录（`pluginRecordOf` 读不回），看着成功实则污染日志，因此 **不采用**。
 *
 * 实际通道（已核实宿主源码 dsh-commands/lib/index.js）：
 *   命令执行时 **宿主自己** 在 handler 前后 append `command/run` 与
 *   `command/done`。插件只要正常提供 `/agent-notes` 命令，日志里自然就有
 *   `name: "agent-notes"` + `args: "on|off|reset"`。本模块只做纯折叠，
 *   一行日志都不写 —— 零依赖约束因此不破。
 *
 * 带 commandId 的会话覆盖等匹配的成功回执才生效，避免写盘失败时误报。
 * 全局默认读当前磁盘镜像，交错执行的命令可能在对应回执前就读到新值。
 */
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { MIRROR_SUFFIX, defaultStateFile, isGlobalMirror, readJson, writeJsonAtomic } from './state.js';

/** 宿主的开关投影键，与看板是否可用无关。 */
export const PROJECTION_KEY = 'agentNotes';

// 日志中断可能只留下 run；检查点只保留最近的未完成开关。
const MAX_PENDING = 32;

/** 命令名：投影只认这条命令的事件。 */
export const COMMAND_NAME = 'agent-notes';

/**
 * 投影状态 schema。
 *
 * 纯 JSON、可持久化（DSH 要求 projection state 必须是 plain JSON）。
 *
 * @typedef {object} AgentNotesProjectionState
 * @property {boolean | null} enabled 本会话已生效的覆盖；null = 跟随全局。
 * @property {string | null}  lastArg 最后一条命令的参数原文，便于诊断。
 * @property {number}         seq     最后一条相关事件的序号，-1 表示从未。
 * @property {Array<{id: string, raw: string}>} pending 按启动顺序等待结果的开关。
 */

/**
 * 空状态。
 *
 * @returns {AgentNotesProjectionState} 初始状态。
 */
export function emptyProjectionState() {
  return { enabled: null, lastArg: null, seq: -1, pending: [] };
}

/**
 * 把一个参数原文解析成**本会话**的开关意图。
 *
 * 必须与 lib/commands.js 的真实语义严格对齐，否则徽标会撒谎。三条要点：
 *
 *   1. 裸调用 `/agent-notes` 等价于 `status` —— **不改状态**，不能当成 reset。
 *   2. `on --global` / `off --global` 只改**全局默认**，不改本会话覆盖；
 *      本会话若原本无覆盖，其显示值随全局走（由镜像与视图负责）。
 *   3. `status` / `gate` / `init` 以及未知参数都不改状态。
 *
 * @param {string} raw 参数原文。
 * @returns {boolean | null | undefined} true=本会话开，false=本会话关，
 *   null=清除本会话覆盖（回到全局），undefined=不改状态。
 */
export function parseSwitchArg(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return undefined; // 裸调用 = status
  const parts = text.split(/\s+/);
  const action = (parts[0] ?? '').toLowerCase();
  if (parts.length !== 1) return undefined; // 全局操作和非法参数都不改变会话意图。
  if (action === 'reset') return null;
  if (action !== 'on' && action !== 'off') return undefined;
  return action === 'on';
}

/**
 * 判断一条命令是否在改**全局默认**（而非本会话覆盖）。
 *
 * 必须单独识别：`on --global` 不改本会话状态，但会改变本会话**应显示的
 * 值**（未覆盖时跟随全局），因此投影必须借这次事件强制重算视图。
 *
 * @param {string} raw 参数原文。
 * @returns {boolean} 是否为全局操作。
 */
export function isGlobalSwitch(raw) {
  const parts = String(raw ?? '').trim().split(/\s+/);
  const action = (parts[0] ?? '').toLowerCase();
  if (!['on', 'off', 'reset'].includes(action)) return false;
  return parts.length === 2 && parts[1] === '--global';
}

function isSwitch(raw) {
  return typeof raw === 'string' && (parseSwitchArg(raw) !== undefined || isGlobalSwitch(raw));
}

/**
 * 纯折叠：run 带命令和参数，done 只有配对 id 和结果。无 id 的旧日志沿用
 * run 的意图；无关事件必须返回原引用，不触发下游计算。
 *
 * @param {AgentNotesProjectionState} state 折叠到此刻的状态。
 * @param {any} event 一个已提交的会话事件。
 * @returns {AgentNotesProjectionState} 新状态或原引用。
 */
export function applyProjection(state, event) {
  if (event?.type !== 'command/run' && event?.type !== 'command/done') return state;
  const data = event.data;
  if (data === null || typeof data !== 'object') return state;

  const pending = state.pending ?? [];
  const id = data.commandId;
  let raw;
  let index = pending.length;
  if (event.type === 'command/run') {
    if (data.name !== COMMAND_NAME || !isSwitch(data.args)) return state;
    raw = data.args;
    if (id != null) {
      if (typeof id !== 'string' || !id || pending.some(item => item.id === id)) return state;
      return { ...state, pending: [...pending, { id, raw }].slice(-MAX_PENDING) };
    }
  } else {
    index = pending.findIndex(item => item.id === id);
    if (index < 0) return state;
    if (data.kind !== 'success') return { ...state, pending: pending.toSpliced(index, 1) };
    raw = pending[index].raw;
  }

  // 开关在 handler 开头同步提交，较早启动的同范围命令即使晚回执也不能反盖。
  const intent = parseSwitchArg(raw);
  const global = intent === undefined;
  const rest = pending.filter((item, i) => i > index || isGlobalSwitch(item.raw) !== global);
  if (intent === state.enabled && raw === state.lastArg && rest.length === pending.length) return state;
  const seq = Number.isSafeInteger(event.seq) ? event.seq : state.seq;
  return { enabled: global ? state.enabled : intent, lastArg: raw, seq, pending: rest };
}

/**
 * 注册投影。
 *
 * 宿主 API 按鸭子类型使用，服务缺失时静默不注册（例如 headless 组合），
 * 命令与工具仍然可用。
 *
 * 两个**实测踩过的坑**，都只有真机启动才会暴露：
 *   1. Cordis 的**属性访问**在服务未 provide 时直接抛
 *      （"cannot get property \"sessionProjections\" without inject"），
 *      所以 `ctx.sessionProjections ?? 兜底` 拦不住，会让整个插件激活失败。
 *   2. 也不能用 `ctx.get()` 了事：它在服务**尚未就绪**时返回 undefined，
 *      于是投影永远注册不上，徽标恒为「未知」而不报错 —— 属于假绿。
 *
 * 正解是 `ctx.inject([...], cb)`：官方给「可选注册」的形式，会等声明就绪
 * 再回调（与 lib/commands.js、lib/tools.js 同一模式）。
 *
 * @param {any} ctx Cordis 上下文。
 * @param {string} stateFilePath 状态文件绝对路径（镜像据此定位）。
 */
export function registerProjection(ctx, stateFilePath) {
  if (typeof ctx.inject !== 'function') return;

  ctx.inject(['sessionProjections'], (subCtx) => {
    const registry = subCtx.sessionProjections;
    if (registry === undefined || typeof registry.register !== 'function') return;

    // 检查点可能正落在 run 与 done 之间；必须保留可配对的开关参数。
    const stateSchema = {
      parse(value) {
        if (value === null || typeof value !== 'object') return emptyProjectionState();
        const enabled = value.enabled;
        return {
          enabled: enabled === true ? true : enabled === false ? false : null,
          lastArg: typeof value.lastArg === 'string' ? value.lastArg : null,
          seq: Number.isSafeInteger(value.seq) ? value.seq : -1,
          pending: Array.isArray(value.pending) ? value.pending.slice(-MAX_PENDING)
            .filter(item => typeof item?.id === 'string' && item.id && isSwitch(item.raw))
            .map(({ id, raw }) => ({ id, raw })) : []
        };
      }
    };

    // 宿主按 Object.is 抑制推送。仅等待队列变化不发布；开关与镜像各有三种值。
    const views = new Map();

    const viewSchema = {
      parse(value) {
        if (value === null || typeof value !== 'object') {
          return { enabled: true, global: null, session: false };
        }
        return {
          enabled: value.enabled === true,
          global: typeof value.global === 'boolean' ? value.global : null,
          session: value.session === true
        };
      }
    };

    const definition = {
      key: PROJECTION_KEY,
      stateVersion: 2,
      stateSchema,
      init: () => emptyProjectionState(),
      apply: applyProjection,
      wire: {
        viewSchema,
        /**
         * 状态 → 浏览器视图。
         *
         * 未设会话覆盖时跟随全局。即使日志位置相同，每次也要重读 syncMirror
         * 维护的镜像，而不是从命令参数推算全局值。状态文件仍是唯一依据。
         *
         * @param {AgentNotesProjectionState} state 当前状态。
         * @returns {{ enabled: boolean, global: boolean | null, session: boolean }} 视图。
         */
        view: (state) => {
          const global = readMirror(stateFilePath);
          const key = `${state.enabled}:${global}`;
          if (!views.has(key)) {
            views.set(key, { enabled: state.enabled ?? global ?? true, global, session: state.enabled !== null });
          }
          return views.get(key);
        }
      }
    };

    subCtx.effect(() => registry.register(definition), 'agent-notes.projection()');
  });
}

/**
 * 把全局默认镜像到磁盘，供投影视图同步读取。
 *
 * 启动和开关变化时核对，缺失或失同步时补写。写失败不影响开关本身。
 *
 * @param {string} stateFilePath 状态文件绝对路径。
 * @param {boolean | undefined | null} value 全局默认值。
 */
export function syncMirror(stateFilePath, value) {
  writeMirror(stateFilePath, typeof value === 'boolean' ? value : null);
}

/** 旧路径只归 state.json 的纯镜像使用，不能覆盖同目录的另一份状态。 */
function locateMirror(stateFilePath) {
  const state = defaultStateFile(stateFilePath);
  const scoped = state + MIRROR_SUFFIX;
  if (basename(state) !== 'state.json') return { file: scoped };

  const legacy = join(dirname(state), 'global.json');
  const snapshot = readJson(legacy);
  if (isGlobalMirror(snapshot) || !existsSync(legacy)) return { file: legacy, snapshot };
  // 自定义状态刚接管了旧位置时，默认实例可能还没收到下一次变更通知。
  return { file: scoped, fallback: snapshot?.sessions ? state : undefined };
}

/**
 * 未传路径时沿用默认状态文件；自定义镜像按完整文件名隔离，不额外创建目录。
 * @param {string} [stateFilePath] 状态文件路径。
 * @returns {string} 镜像文件绝对路径。
 */
export function mirrorPath(stateFilePath) {
  return locateMirror(stateFilePath).file;
}

/**
 * 原子写全局默认镜像。
 *
 * @param {string | undefined} stateFilePath 状态文件绝对路径。
 * @param {boolean | null} value 全局默认值；null 表示未设置。
 */
export function writeMirror(stateFilePath, value) {
  try {
    const { file, snapshot } = locateMirror(stateFilePath);
    // 缺失和明确写着 null 不是一回事。已占用的位置只替换值不同的纯镜像。
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile()) return;
      const current = snapshot ?? readJson(file);
      if (!isGlobalMirror(current) || current.global === value) return;
    }
    writeJsonAtomic(file, { global: value });
  } catch {
    // 镜像只是显示优化，写失败不得影响开关本身。
    return;
  }
}

/**
 * 同步读全局默认镜像。
 *
 * @param {string | undefined} stateFilePath 状态文件绝对路径。
 * @returns {boolean | null} 镜像值；缺失或损坏时为 null。
 */
export function readMirror(stateFilePath) {
  const { file, snapshot, fallback } = locateMirror(stateFilePath);
  const mirror = snapshot ?? readJson(file);
  if (isGlobalMirror(mirror)) return mirror.global;
  const global = fallback && !existsSync(file) ? readJson(fallback)?.global : undefined;
  return typeof global === 'boolean' ? global : null;
}
