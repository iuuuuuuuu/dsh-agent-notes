/**
 * 笔记看板的数据层：把 `.agents/notes/` 读成浏览器能渲染的结构。
 *
 * 为什么不用会话投影：投影的 `view` 必须是**同步纯函数**，只能读会话日志
 * 折叠出的 state，读不到文件系统（已核实源码 `view: state => wire.view(state)`）。
 * 笔记内容在磁盘上、且随时可能被编辑器改动，所以走 HTTP 路由实时读，
 * 与 `dsh-better-sidebar` 读文件树的通道一致（`ctx.webServer.register`）。
 *
 * 入口和可见性探测只用 Node 内建，完整扫描按需解析正文。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { parseNoteMarkdown, sectionText } from './note-markdown.js';

/** 生命周期目录（archived 单独处理，不进常规列表）。 */
const LIFECYCLES = ['proposed', 'implemented', 'rejected', 'archived'];

/** 合法分类，与上游脚本的封闭集一致。 */
const CLASSES = ['feature', 'bug-fix', 'simplification', 'architecture', 'process', 'testing'];

/** 单篇笔记正文上限，防止看板把超大文件整个塞进内存。 */
const MAX_BODY_BYTES = 256 * 1024;

// 看板枚举与随后的检索解析均同步执行，共用扫描轮次，避免顺序访问超过容量时整轮互相逐出。
let scanGeneration = 0;

/** 两层各自限额；按字符串和集合元素估算留存成本，不保留语法树或调用方的对象。 */
export function createNoteCache() {
  const entries = new Map();
  const maxEntries = 1024;
  const maxBytes = 16 * 1024 * 1024;
  let bytes = 0, hits = 0, misses = 0;
  function remove(key) {
    const old = entries.get(key);
    if (old) bytes -= old.cost;
    entries.delete(key);
  }
  return {
    get(key, valid) {
      const entry = entries.get(key);
      if (!entry || !valid(entry.value)) {
        remove(key);
        misses++;
        return undefined;
      }
      entries.delete(key);
      entry.generation = scanGeneration;
      entries.set(key, entry);
      hits++;
      return entry.value;
    },
    set(key, value, weight) {
      remove(key);
      const cost = weight + 2 * key.length + 256;
      if (cost > maxBytes) return;
      while (entries.size >= maxEntries || bytes + cost > maxBytes) {
        const oldest = entries.keys().next().value;
        if (entries.get(oldest).generation === scanGeneration) return;
        remove(oldest);
      }
      entries.set(key, { value, cost, generation: scanGeneration });
      bytes += cost;
    },
    stats: () => ({ entries: entries.size, bytes, maxEntries, maxBytes, hits, misses })
  };
}

const parsedNotes = createNoteCache();
export const noteCacheStats = parsedNotes.stats;

// 只关联本轮扫描的对象，不把内部候选链接写进可序列化的看板数据。
const inlineParts = new WeakMap();

function readCached(full, stat) {
  const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const cached = parsedNotes.get(full, entry => entry.stamp === stamp);
  if (cached) return cached;
  const entry = { stamp, body: readFileSync(full, 'utf8') };
  parsedNotes.set(full, entry, 2 * entry.body.length);
  return entry;
}

function readParsed(full, id, entry) {
  if (entry.parsed) return entry.parsed;
  const parsed = parseNoteMarkdown(entry.body, id);
  let cost = 4 * entry.body.length + 128 * parsed.headings.length;
  for (const link of parsed.links) cost += 64 + 2 * link.length;
  for (const ref of parsed.citations) cost += 96 + 2 * ref.value.length;
  for (const relation of parsed.relations) cost += 96 + 2 * relation.id.length;
  parsedNotes.set(full, { ...entry, parsed }, cost);
  return parsed;
}

/** 同步解析头块与真实顶层二级标题，保留未经裁剪的原文。 */
export function parseNote(text) {
  const { title, status, headings } = parseNoteMarkdown(text);
  return { title, status, sections: headings, body: text };
}

/** 检索复用本轮看板的解析结果，不能把内部集合暴露给调用方。 */
export function inlineEvidence(note) {
  const cached = inlineParts.get(note);
  const data = cached && cached.id === note.id && cached.body === note.rawBody
    ? cached : parseNoteMarkdown(note.rawBody, note.id);
  return {
    sections: new Map(data.sections),
    citations: data.citations.map(item => ({ ...item })),
    relations: data.relations.map(item => ({ ...item }))
  };
}

const DATED_NOTE = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/;
const NOTE_HEADER = /^\uFEFF?# Agent Note[:：][ \t]*\S/;

/** 列表仍展示待修正文档；只有日期命名且首行是笔记标题的文件能成为关系目标。 */
export function noteTargetIds(notes) {
  const ids = new Set();
  for (const note of notes) {
    if (note.date && NOTE_HEADER.test(note.body ?? note.rawBody)) ids.add(note.id);
  }
  return ids;
}

// 文件或目录可能刚被删除；其余读错只有会话内的宽容探测能跳过，不能发布残缺的快照。
function readIfPresent(read, strict) {
  try { return read(); }
  catch (error) {
    if (!strict || error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function entries(dir, strict = true) {
  return readIfPresent(() => readdirSync(dir, { withFileTypes: true }), strict);
}

/** 枚举原文。可见性探测不解析 Markdown，也不跟随生命周期或分类目录链接。 */
function* readNoteFiles(root, dirs, { probe = false, strict = true, target } = {}) {
  for (const lifecycle of LIFECYCLES) {
    if (target && lifecycle !== target.lifecycle) continue;
    if (!dirs.some(entry => entry.name === lifecycle && entry.isDirectory())) continue;
    const lifecycleDir = join(root, lifecycle);
    for (const classDir of entries(lifecycleDir, strict) ?? []) {
      if (target && classDir.name !== target.cls) continue;
      /* 未知分类不猜：跳过并在结果里不带它，避免看板显示出门禁会拒的东西。 */
      if (!classDir.isDirectory() || !CLASSES.includes(classDir.name)) continue;
      const classPath = join(lifecycleDir, classDir.name);
      for (const file of entries(classPath, strict) ?? []) {
        if (target && file.name !== target.name) continue;
        // 翻译旁挂不是独立笔记；完整看板仍列出其他待修正文档。
        if (!file.isFile() || !file.name.endsWith('.md') || file.name.endsWith('.zh.md')) continue;
        if (probe && !DATED_NOTE.test(file.name)) continue;
        const full = resolve(classPath, file.name);
        const stat = readIfPresent(() => statSync(full, { bigint: true }), strict);
        if (!stat || stat.size > MAX_BODY_BYTES) continue;
        const entry = readIfPresent(() => readCached(full, stat), strict);
        if (entry) yield { full, stat, entry, lifecycle, cls: classDir.name, name: file.name };
      }
    }
  }
}

/**
 * 扫一棵标准生命周期/分类笔记树，保留现有看板的排序与数据形状。
 * @param {string} root 笔记根。
 * @returns {Array<object>} 可读笔记列表。
 */
export function scanNotes(root) {
  scanGeneration++;
  return scanRoot(root).notes;
}

function scanRoot(root, target) {
  const dirs = entries(root);
  const notes = [];
  if (!dirs) return { exists: false, notes };
  for (const { full, stat, entry, lifecycle, cls, name } of readNoteFiles(root, dirs, { target })) {
    const id = `${lifecycle}/${cls}/${name}`;
    const parsed = readParsed(full, id, entry);
    const dateMatch = DATED_NOTE.exec(name);
    const note = {
      id, lifecycle, class: cls,
      file: relative(root, full).split('\\').join('/'),
      date: dateMatch?.[1] ?? '',
      slug: dateMatch?.[2] ?? basename(name, '.md'),
      title: parsed.title,
      status: parsed.status,
      sections: [...parsed.headings],
      bytes: Number(stat.size),
      mtimeMs: Number(stat.mtimeNs) / 1e6,
      body: parsed.body
    };
    inlineParts.set(note, parsed);
    notes.push(note);
  }
  /* 新的在前：看板默认看最近的决策。 */
  notes.sort((a, b) => (a.date === b.date ? a.file.localeCompare(b.file) : b.date.localeCompare(a.date)));
  return { exists: true, notes };
}

/**
 * 可见性只要求存在真实决策笔记，不要求整棵树已过门禁。
 * 找到第一篇就返回，避免四秒轮询时读完项目的数百篇正文。
 * @param {string} root 笔记根。
 * @param {{ strict?: boolean }} [options] 状态路由要求报告读错；会话自动策略默认跳过。
 * @returns {boolean} 是否有独立决策笔记。
 */
export function hasAgentNotes(root, { strict = false } = {}) {
  scanGeneration++;
  const dirs = entries(root, strict);
  if (!dirs) return false;
  for (const { entry } of readNoteFiles(root, dirs, { probe: true, strict })) {
    if (NOTE_HEADER.test(entry.body)) return true;
  }
  return false;
}

/**
 * 汇总成看板快照。
 *
 * @param {string} root 笔记根。
 * @returns {{ root: string, exists: boolean, total: number,
 *   byLifecycle: Record<string, number>, byClass: Record<string, number>,
 *   notes: ReturnType<typeof scanNotes> }} 快照。
 */
export function buildBoard(root) {
  scanGeneration++;
  const { exists, notes } = scanRoot(root);
  const byLifecycle = {};
  const byClass = {};
  for (const note of notes) {
    byLifecycle[note.lifecycle] = (byLifecycle[note.lifecycle] ?? 0) + 1;
    byClass[note.class] = (byClass[note.class] ?? 0) + 1;
  }
  return { root: resolve(root), exists, total: notes.length, byLifecycle, byClass, notes };
}

/**
 * 扫一组笔记根并合并。
 *
 * 为什么需要多根：一个仓库可以有多个 git worktree（`wt-port`、`wt-ctx`…），
 * 笔记常写在当前分支所在的 worktree 里，而会话 cwd 可能落在别的工作树上。
 * 只扫一个根会让别的 worktree 里的笔记凭空消失（实测：主仓库零篇、
 * wt-port 一篇，看板却显示「这个仓库还没有 .agents/notes」）。
 *
 * 去重规则是**先到先得**：调用方把当前 worktree 的根排在前面，因此同一条
 * 笔记（同 `id`）以当前工作树为准 —— 与 git 里「当前 checkout 说了算」一致。
 * 同 id 但被覆盖时记 `shadowedBy`，让界面能说清「这条还有别的版本」，
 * 而不是悄悄吞掉。
 *
 * @param {string[]} roots 笔记根列表（顺序即优先级）。
 * @returns {{ roots: string[], exists: boolean, total: number,
 *   byLifecycle: Record<string, number>, byClass: Record<string, number>,
 *   notes: Array<object> }} 合并后的快照。
 */
export function buildBoardFromRoots(roots) {
  scanGeneration++;
  const list = Array.isArray(roots) ? [...new Set(roots.filter(r => typeof r === 'string' && r).map(r => resolve(r)))] : [];
  const seen = new Map();
  const notes = [];
  const byLifecycle = {};
  const byClass = {};
  let anyExists = false;

  for (const root of list) {
    const snapshot = scanRoot(root);
    if (snapshot.exists) anyExists = true;
    for (const note of snapshot.notes) {
      const existing = seen.get(note.id);
      if (existing !== undefined) {
        /* 同 id 已收录：当前工作树优先，后来的只记一笔来源。 */
        existing.shadowedBy.push(root);
        if (existing.body !== note.body) existing.divergentRoots.push(root);
        continue;
      }
      const entry = Object.assign(note, { sourceRoot: root, shadowedBy: [], divergentRoots: [] });
      seen.set(note.id, entry);
      notes.push(entry);
      byLifecycle[note.lifecycle] = (byLifecycle[note.lifecycle] ?? 0) + 1;
      byClass[note.class] = (byClass[note.class] ?? 0) + 1;
    }
  }

  return {
    roots: list,
    exists: anyExists,
    total: notes.length,
    byLifecycle,
    byClass,
    notes
  };
}

/** 单篇只比较当次枚举出的目录项，路径仍由实际条目构造，不用输入的 id 拼接。 */
export function readInlineNote(root, id) {
  if (typeof id !== 'string') return;
  const [lifecycle, cls, name, extra] = id.split('/', 4);
  if (!name || extra !== undefined || !DATED_NOTE.test(name)) return;
  scanGeneration++;
  const [note] = scanRoot(root, { lifecycle, cls, name }).notes;
  if (note?.file === id) return inlineRow(note);
}

// 两条路径共用标题、原文与解析证据；只有完整扫描才生成各节预览和笔记间的关系。
function inlineRow(note, knownIds, merged) {
  const parts = inlineParts.get(note);
  const row = {
    id: note.file,
    slug: note.slug,
    lifecycle: note.lifecycle,
    cls: note.class,
    date: note.date,
    title: /^Agent Note[^:：]*[:：]\s*(.*)$/.exec(note.title)?.[1].trim() ?? note.slug,
    status: note.status,
    ...(knownIds && {
      problem: sectionText(parts.sections, 'problem') ?? '',
      decision: sectionText(parts.sections, 'decision', note) ?? '',
      alternatives: sectionText(parts.sections, 'alternatives') ?? '',
      consequences: sectionText(parts.sections, 'consequences') ?? '',
      outLinks: parts.links.filter(id => knownIds.has(id))
    }),
    ...(merged && { sourceRoot: note.sourceRoot, shadowedBy: note.shadowedBy, divergentRoots: note.divergentRoots }),
    rawBody: note.body
  };
  inlineParts.set(row, parts);
  return row;
}

/**
 * 转成上游官方看板认的数据格式（`window.__INLINE_DATA__`）。
 *
 * 为什么要这个：官方看板 `assets/agent-notes-board.html` 是一个成品 UI，
 * 它自己会读 `window.__INLINE_DATA__` 并渲染。与其自己拼一套丑的，
 * 不如把数据喂给它 —— 视觉与交互随上游更新，我们只管数据。
 *
 * 字段必须与上游 `build-board.ts` 的返回对象一致，否则看板渲染不出来。
 *
 * @param {string | string[]} root 笔记根，或一组根（多个 git worktree）。
 * @returns {Array<object>} 官方格式的笔记数组。
 */
export function buildInlineData(root) {
  const merged = Array.isArray(root);
  const notes = merged ? buildBoardFromRoots(root).notes : scanNotes(root);
  const knownIds = noteTargetIds(notes);
  return notes.map(note => inlineRow(note, knownIds, merged));
}
