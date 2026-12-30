/**
 * 解析工具与命令当前所在的工作目录。
 *
 * 为什么单独抽出来（实测踩过的坑）：
 *
 * Agent 接口**只有 `id` 一个字段**（见 @deepseek-ai/dsh-agent 的 types.d.ts），
 * 根本没有 `cwd`。过去工具里写 `exec.agent.cwd` 永远拿到 `undefined`，于是
 * 静默回退到 `process.cwd()` —— 那是 **DSH 自己的进程目录**（例如
 * `C:\...\dependencies\dsh`），不是用户当前会话的仓库。后果很严重：
 *
 *   - 笔记树指错地方，用户仓库里明明有笔记却"0 篇"；
 *   - 更糟的是那个目录通常也有 `.agents/notes`（DSH 自己的开发笔记），
 *     于是门禁**真的跑通了并返回绿** —— 测的根本不是用户的仓库。
 *     这属于「假绿门禁」，是明令禁止的形态。
 *
 * 会话头只记录起点。每次调用都查询当前工作目录，切换工作树后不能再读起点。
 * 这里只选择工作目录；单根服务再向上找仓库，看板仍能从工作目录枚举多个根。
 */
import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export const NO_CWD = 'NO_SESSION_CWD';
export const REMOTE_CWD = 'REMOTE_SESSION_CWD';

function unavailable(detail) {
  return { ok: false, reason: NO_CWD, detail: `无法确定工作目录：${detail}。若需直接调用工具，请显式传入 cwd（绝对路径）。` };
}

/* 旧宿主可能没有 workingDirectory，未注入的服务也可能拒绝访问。 */
function service(ctx, name) {
  try {
    return ctx?.get?.(name);
  } catch {
    return undefined;
  }
}

function directory(cwd, source) {
  try {
    // 避免已移除的工作树落到上级仓库，或被 init 重新建出来。
    if (statSync(cwd).isDirectory()) return { ok: true, cwd, source };
  } catch {
    return unavailable('指定目录不存在或无法访问');
  }
  return unavailable('指定路径不是目录');
}

/**
 * @param {any} ctx 宿主上下文。
 * @param {any} exec 命令或工具执行上下文。
 * @param {string} [explicit] 显式覆盖；相对路径只相对当前会话。
 * @returns {{ ok: true, cwd: string, source: string } | { ok: false, reason: string, detail: string, pending?: boolean }}
 */
export function resolveTargetCwd(ctx, exec, explicit) {
  const argument = typeof explicit === 'string' ? explicit.trim() : '';
  const id = exec?.agent?.id;
  const sessions = service(ctx, 'sessions');
  let session;
  try {
    if (id !== undefined) session = sessions?.get?.(id);
  } catch {
    return unavailable('无法读取 sessions 中的会话');
  }
  const working = service(ctx, 'workingDirectory');
  try {
    // 显式路径也不能把远程项目映射到本机的同名目录。
    if (session && working?.host?.(session)) {
      return { ok: false, reason: REMOTE_CWD, detail: '当前会话使用远程工作目录，不能用本机文件执行。' };
    }
    if (isAbsolute(argument)) return directory(resolve(argument), 'argument');
    if (!session) {
      return { ...unavailable(sessions ? '会话尚未加载，请切到该会话或重新打开看板' : 'sessions 服务不可用'), pending: true };
    }
    const original = session.header?.cwd;
    const current = typeof working?.get === 'function' ? working.get(session) : original;
    // get 在从未记录目录时会返回部署默认值；不能把它当作项目。
    if (typeof current !== 'string' || !isAbsolute(current)) return unavailable('没有有效的绝对路径');
    const hasOriginal = typeof original === 'string' && isAbsolute(original);
    if (!hasOriginal && (!working?.defaultDirectory || resolve(current) === resolve(working.defaultDirectory))) {
      return unavailable('会话没有明确的本地项目目录');
    }
    return directory(resolve(current, argument), argument ? 'argument' : 'session');
  } catch {
    return unavailable('无法读取会话当前的工作目录');
  }
}
