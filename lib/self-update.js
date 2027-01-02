/**
 * 内置技能后台更新：main 只做版本探针；内容来自本仓库同一发布标签。
 * 整批验证后逐文件替换，失败时逆序恢复。不是跨文件原子切换。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { needsPatchCopy, patchVendoredScript } from './vendored-patch.js';
import { compareCore, readPluginVersion } from './version-notice.js';

const SKILL_REL = 'skills/agent-notes';
export const SKILL_COPY_DIR = fileURLToPath(new URL(`../${SKILL_REL}`, import.meta.url));
const SYNCED_VERSION_FILE = '.synced-version';
export const UPDATE_SOURCE = Object.freeze({
  slug: 'iuuuuuuuu/dsh-agent-notes',
  branch: 'main',
  prefix: `/${SKILL_REL}`
});

/** 单次自更新的总超时（毫秒）。超时即放弃，保留现有副本。 */
const UPDATE_TIMEOUT_MS = 30_000;

/** 并发拉取文件数上限，避免一次打太多请求被 CDN 限流。 */
const FETCH_CONCURRENCY = 4;
const CDN = `https://fastly.jsdelivr.net/gh/${UPDATE_SOURCE.slug}`;
const RELEASE = /^[0-9]+[.][0-9]+[.][0-9]+$/;
const REQUIRED = [
  'SKILL.md', 'assets/agent-notes-board.html', 'scripts/agent-note-tree.ts',
  'scripts/verify-agent-note-tree.ts', 'scripts/verify-agent-note-format.ts',
  'scripts/verify-archived-agent-notes.ts', 'scripts/archive-agent-note.ts'
];

function digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

async function fetchBytes(url, signal) {
  try {
    const response = await fetch(url, { signal, redirect: 'error' });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
  } catch {
    // 单次传输失败不让其他并发请求失去等待者；收齐后按阶段报错。
    return undefined;
  }
}

async function fetchJson(url, signal) {
  const bytes = await fetchBytes(url, signal);
  if (!bytes) return undefined;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
}

async function resolveRemoteVersion(signal) {
  const pkg = await fetchJson(`${CDN}@${UPDATE_SOURCE.branch}/package.json`, signal);
  return typeof pkg?.version === 'string' && RELEASE.test(pkg.version) ? pkg.version : undefined;
}

// 与 sync-upstream 枚举范围一致，拒绝别名、大小写冲突、路径穿越和运行时标记。
function validateManifest(manifest, intent) {
  if (manifest?.version !== 1 || !manifest.files || typeof manifest.files !== 'object'
      || Array.isArray(manifest.files) || typeof manifest.ref !== 'string' || !manifest.ref
      || manifest.ref !== intent?.ref) return 'invalid-manifest';
  const entries = Object.entries(manifest.files);
  const seen = new Set();
  for (const [rel, hash] of entries) {
    const key = rel.toLowerCase();
    if ((rel !== 'SKILL.md' && !/^(references|templates|scripts|assets)[/][a-zA-Z0-9_-][a-zA-Z0-9_.-]*[.][a-zA-Z0-9]+$/.test(rel))
        || seen.has(key)) return 'unsafe-path';
    if (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash)) return 'invalid-manifest';
    seen.add(key);
  }
  if (entries.length !== intent.fileCount || REQUIRED.some(rel => !Object.hasOwn(manifest.files, rel))) {
    return 'incomplete-manifest';
  }
}

/**
 * 分批并发拉取，保持结果顺序。
 *
 * @param {string[]} items 待处理项。
 * @param {number} limit 并发数。
 * @param {(item: string) => Promise<any>} worker 处理函数。
 * @returns {Promise<any[]>} 结果数组。
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

function stat(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}

// 摘要相符不代表本机插件仍能打补丁。只在内存试打，发布原文才是提交对象。
function patchFailure(rel, bytes) {
  if (!rel.startsWith('scripts/')) return;
  const name = rel.slice('scripts/'.length);
  if (needsPatchCopy(name)) return patchVendoredScript(name, bytes.toString('utf8')).reason;
}

// 不沿目标目录内的链接读写，也不把目录、设备或管道当成普通文件。
function inspectLocal(root, entries) {
  const base = stat(root);
  if (base && !base.isDirectory()) return { reason: 'unsafe-path' };
  const previous = new Map();
  let synced;
  for (const rel of [...Object.keys(entries), SYNCED_VERSION_FILE]) {
    const path = join(root, rel);
    const parent = stat(dirname(path));
    if (parent && !parent.isDirectory()) return { reason: 'unsafe-path' };
    const file = stat(path);
    if (file && !file.isFile()) return { reason: 'unsafe-path' };
    const bytes = file && fs.readFileSync(path);
    if (rel === SYNCED_VERSION_FILE) {
      synced = bytes?.toString('utf8').trim();
    } else {
      const actual = bytes && digest(bytes);
      if (actual !== entries[rel]) {
        previous.set(rel, actual);
      } else {
        // 只检查确认属于该发布的字节；旧脚本不兼容时仍允许下载修复。
        const reason = patchFailure(rel, bytes);
        if (reason) return { reason };
      }
    }
  }
  return { previous, synced };
}

// 临时目录与目标同级，不把中间产物暴露给技能读取者。备份全部就绪才开始提交。
function commit(root, files) {
  const work = fs.mkdtempSync(join(dirname(root), '.an-skill-update-'));
  const applied = [];
  const created = [];
  let failure;
  try {
    const staged = files.map(([rel, content], i) => {
      const target = join(root, rel);
      const temp = join(work, `new-${i}`);
      fs.writeFileSync(temp, content, { flag: 'wx' });
      const backup = stat(target) && join(work, rel);
      if (backup) {
        fs.mkdirSync(dirname(backup), { recursive: true });
        fs.copyFileSync(target, backup);
      }
      return { target, temp, backup };
    });
    for (const entry of staged) {
      const dir = dirname(entry.target);
      for (const path of new Set([root, dir])) {
        if (!stat(path)) {
          fs.mkdirSync(path);
          created.push(path);
        }
      }
      fs.renameSync(entry.temp, entry.target);
      applied.push(entry);
    }
  } catch {
    failure = 'write-failed';
    for (const { target, backup } of applied.reverse()) {
      try {
        if (backup) fs.renameSync(backup, target);
        else fs.unlinkSync(target);
      } catch {
        failure = 'rollback-failed';
      }
    }
    for (const dir of created.reverse()) {
      try { fs.rmdirSync(dir); } catch { failure = 'rollback-failed'; }
    }
  }
  // 恢复失败时保留剩余备份；已提交后清理失败不能把更新误报为未生效。
  if (failure !== 'rollback-failed') {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {
      return failure ? { reason: failure } : { warning: 'cleanup-failed' };
    }
  }
  return failure ? { reason: failure } : {};
}

async function runUpdate(root, checkOnly, signal) {
  const version = await resolveRemoteVersion(signal);
  const failed = reason => ({ status: 'failed', reason, ...(version && { version }) });
  if (!version) return failed('version-unavailable');
  const installed = readPluginVersion();
  if (!installed || compareCore(version, installed) < 0) return failed('stale-version');

  // tag 尚不可用时留待下次，不用浮动分支拼出一套文件。
  const source = `${CDN}@v${version}`;
  const [pkg, manifest, intent] = await Promise.all(
    ['package.json', 'tools/upstream-manifest.json', 'upstream.json'].map(path => fetchJson(`${source}/${path}`, signal))
  );
  if (pkg?.version !== version) return failed('release-unavailable');
  const reason = validateManifest(manifest, intent);
  if (reason) return failed(reason);
  const local = inspectLocal(root, manifest.files);
  if (local.reason) return failed(local.reason);
  if (RELEASE.test(local.synced) && compareCore(version, local.synced) < 0) return failed('stale-version');
  const files = local.previous.size;
  if (!files) return { status: 'current', files, version };

  const fetched = await mapLimit(Object.keys(manifest.files), FETCH_CONCURRENCY, async rel => {
    const bytes = await fetchBytes(`${source}${UPDATE_SOURCE.prefix}/${rel}`, signal);
    return [rel, bytes];
  });
  const missing = fetched.filter(([, bytes]) => !bytes).length;
  if (missing) return failed(`fetch-incomplete:${missing}`);
  for (const [rel, bytes] of fetched) {
    if (!bytes.length || digest(bytes) !== manifest.files[rel]) return failed('digest-mismatch');
    const reason = patchFailure(rel, bytes);
    if (reason) return failed(reason);
  }
  // 网络等待期间另一轮更新可能已完成；重读路径、版本和差异，拒绝过时计划。
  const now = inspectLocal(root, manifest.files);
  if (now.reason) return failed(now.reason);
  if (now.synced !== local.synced || now.previous.size !== files
      || [...now.previous].some(([rel, hash]) => !local.previous.has(rel) || hash !== local.previous.get(rel))) {
    return failed('target-changed');
  }
  if (checkOnly) return { status: 'available', files, version };
  const changes = fetched.filter(([rel]) => local.previous.has(rel));
  changes.push([SYNCED_VERSION_FILE, `${version}\n`]);
  const result = commit(root, changes);
  if (result.reason) return failed(result.reason);
  return { status: 'updated', files, version, ...result };
}

// 观察者失败不能改变已经落盘的结果，也不能造成后台未处理的 rejection。
async function notify(fn, value) {
  if (typeof fn !== 'function') return;
  try { await fn(value); } catch { return false; }
}

/**
 * @param {{ checkOnly?: boolean, targetDir?: string, log?: Function, onUpdated?: Function, onResult?: Function }} [options]
 * @returns {Promise<{ status: 'current'|'available'|'updated'|'failed', files?: number, version?: string, reason?: string }>}
 */
export async function updateSkillCopy(options = {}) {
  const signal = AbortSignal.timeout(UPDATE_TIMEOUT_MS);
  let result;
  try {
    const root = options.targetDir ? resolve(options.targetDir) : SKILL_COPY_DIR;
    result = await runUpdate(root, options.checkOnly === true, signal);
  } catch {
    result = { status: 'failed', reason: 'local-io' };
  }
  if (signal.aborted && result.status === 'failed') result.reason = 'timeout';
  if (result.status === 'updated') {
    await notify(options.onUpdated);
    await notify(options.log, `技能副本已更新 ${result.files} 个文件（${UPDATE_SOURCE.slug}@v${result.version}）`);
  }
  await notify(options.onResult, result);
  return result;
}

/** 启动路径始终同步返回 undefined；关闭自动检查不影响显式调用。 */
export function scheduleSkillUpdate(options = {}) {
  if (options.enabled === false) {
    void notify(options.onResult, { status: 'disabled' });
    return;
  }
  void updateSkillCopy(options);
}
