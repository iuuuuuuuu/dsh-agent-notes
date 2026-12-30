/** 笔记库只在已启用的会话上注册，读取时再加载 Markdown 解析器。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { within } from './source-path.js';
import { resolveTargetCwd } from './target.js';

const text = { type: 'string' };
const files = { type: 'array', items: text };
const page = { offset: { type: 'integer' }, limit: { type: 'integer' } };
const definitions = {
  search: ['按词、状态、类别查决策；默认不查归档。', { query: text, lifecycle: text, cls: text }],
  read: ['按 id 读笔记或某节，按字符分页。', { id: text, section: text }, ['id']],
  related: ['按相对路径关联，默认查 Git 变更。', { files }],
  assess: ['建议新建、更新、引用或免写，默认查 Git。', { query: text, files }],
  health: ['查重复、过期、失效与冲突线索。', {}]
};

const runFile = promisify(execFile);
async function changedFiles({ root, repoRoot }, signal) {
  const { stdout } = await runFile('git', [
    '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'
  ], { cwd: repoRoot, windowsHide: true, signal, timeout: 4000, maxBuffer: 512 * 1024, encoding: 'utf8' });
  const paths = stdout.split('\0').filter(Boolean).map(row => row.slice(3)).filter(path =>
    !path.startsWith('.workspace/') && !within(root, resolve(repoRoot, path)));
  return [...new Set(paths)];
}

export function mountQueries(ctx, entry, runtime, deps) {
  const disposers = [];
  const release = () => { for (const dispose of disposers.splice(0).reverse()) dispose(); };
  const { agent } = entry;
  const current = () => entry.release === release && resolveTargetCwd(ctx, { agent }).cwd === entry.cwd;
  try {
    for (const [action, [description, fields, required]] of Object.entries(definitions)) {
      const properties = action === 'assess' ? fields : { ...fields, ...page };
      const dispose = runtime.register({
        name: `agent_notes_${action}`, description,
        parameters: { type: 'object', properties, ...(required && { required }), additionalProperties: false },
        output: { schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args = {}, exec) {
          const fail = error => ({ ok: false, action, error });
          if (exec?.agent?.id !== agent.id || exec.host || !current()) return fail('会话或工作区已切换，请重新查询。');
          if (!args || typeof args !== 'object' || Array.isArray(args)
              || Object.keys(args).some(key => !Object.hasOwn(properties, key))) {
            return fail('请只传入声明的笔记查询参数。');
          }
          const location = { root: deps.notes.root(entry.cwd), repoRoot: deps.notes.repoRoot(entry.cwd) };
          // 评估基于所有候选推断，只展示前三条；更多证据用 related 分页。
          const options = { ...args, ...location, ...(action === 'assess' && { limit: 3 }) };
          const git = fields.files && args.files === undefined;
          if (git) {
            try { options.files = await changedFiles(location, exec?.signal); }
            catch { return fail('无法读取 Git 变更，请显式提供仓库相对 files。'); }
          }
          if (options.files?.length > 128) return fail('变更超过 128 个文件，请分批指定 files。');
          const { queryNotes } = await import('./knowledge.js');
          if (!current() || exec?.signal?.aborted) return fail('查询已取消或会话已切换。');
          const result = queryNotes(action, options);
          if (git && result.ok) result.changedFiles = options.files.length;
          if (action === 'assess' && result.ok) {
            delete result.nextOffset;
            result.coordination = agent.session?.header?.origin === 'subagent'
              ? '将候选、取舍和建议交给主控，未获明确分工时不重复写入。'
              : '按决定合并各任务建议，核对归属后指定唯一执笔者。';
          }
          return result;
        }
      });
      disposers.push(dispose);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
