/**
 * 笔记看板的数据层：把 `.agents/notes/` 读成浏览器能渲染的结构。
 *
 * 为什么不用会话投影：投影的 `view` 必须是**同步纯函数**，只能读会话日志
 * 折叠出的 state，读不到文件系统（已核实源码 `view: state => wire.view(state)`）。
 * 笔记内容在磁盘上、且随时可能被编辑器改动，所以走 HTTP 路由实时读，
 * 与 `dsh-better-sidebar` 读文件树的通道一致（`ctx.webServer.register`）。
 *
 * 零依赖：只用 node 内建。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, posix, relative, resolve } from 'node:path';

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

function readParsed(full, id, stat) {
  const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const cached = parsedNotes.get(full, entry => entry.stamp === stamp);
  if (cached) return cached;
  const parsed = parseNote(readFileSync(full, 'utf8'));
  const raw = parsed.body;
  const parts = {
    title: /^# Agent Note[^:：]*[:：]\s*(.*)$/m.exec(raw)?.[1].trim(),
    problem: extractSection(raw, 'Problem|问题'),
    decision: extractSection(raw, 'Decision|Proposal|决策|提案'),
    alternatives: extractSection(raw, 'Alternatives considered|曾考虑的替代方案|曾考虑的备选'),
    consequences: extractSection(raw, 'Consequences|后果'),
    links: collectLinks(raw, id)
  };
  const entry = { stamp, parsed, parts };
  const linksCost = parts.links.reduce((sum, link) => sum + 64 + 2 * link.length, 0);
  parsedNotes.set(full, entry, 4 * raw.length + 64 * parsed.sections.length + linksCost);
  return entry;
}

/**
 * 解析笔记头块与章节。
 *
 * 只做看板需要的浅解析：标题、Status 行、以及 `## ` 小节标题列表。
 * 不做完整 markdown 渲染 —— 那交给浏览器侧，宿主只给结构化数据。
 *
 * @param {string} text 笔记全文。
 * @returns {{ title: string, status: string, sections: string[], body: string }} 解析结果。
 */
export function parseNote(text) {
  const lines = text.split(/\r?\n/);
  const titleLine = lines.find((line) => /^#\s+/.test(line)) ?? '';
  const title = titleLine.replace(/^#\s+/, '').trim();
  const statusLine = lines.find((line) => /^Status[:：]/.test(line)) ?? '';
  const status = statusLine.replace(/^Status[:：]\s*/, '').trim();
  const sections = [];
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match !== null && match[1] !== undefined) sections.push(match[1]);
  }
  return { title, status, sections, body: text };
}

const DATED_NOTE = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/;

/** 枚举可读笔记；可见性检查可以先筛文件名，再在首个命中处停止。 */
function* readNotes(root, include = () => true) {
  if (!existsSync(root)) return;
  for (const lifecycle of LIFECYCLES) {
    const lifecycleDir = join(root, lifecycle);
    let classDirs = [];
    try {
      if (!lstatSync(lifecycleDir).isDirectory()) continue;
      classDirs = readdirSync(lifecycleDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const classDir of classDirs) {
      /* 未知分类不猜：跳过并在结果里不带它，避免看板显示出门禁会拒的东西。 */
      if (!CLASSES.includes(classDir.name)) continue;
      const classPath = join(lifecycleDir, classDir.name);
      let files = [];
      try {
        files = readdirSync(classPath, { withFileTypes: true }).filter((e) => e.isFile());
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.name.endsWith('.md') || !include(file.name)) continue;
        const full = resolve(classPath, file.name);
        const id = `${lifecycle}/${classDir.name}/${file.name}`;
        let stat;
        let entry;
        try {
          stat = statSync(full, { bigint: true });
          if (stat.size > MAX_BODY_BYTES) continue;
          entry = readParsed(full, id, stat);
        } catch {
          continue;
        }
        const { parsed, parts } = entry;
        const dateMatch = DATED_NOTE.exec(file.name);
        const note = {
          id,
          lifecycle,
          class: classDir.name,
          file: relative(root, full).split('\\').join('/'),
          date: dateMatch?.[1] ?? '',
          slug: dateMatch?.[2] ?? basename(file.name, '.md'),
          title: parsed.title,
          status: parsed.status,
          sections: [...parsed.sections],
          bytes: Number(stat.size),
          mtimeMs: Number(stat.mtimeNs) / 1e6,
          body: parsed.body
        };
        inlineParts.set(note, parts);
        yield note;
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
  return scanRoot(root);
}

function scanRoot(root) {
  const out = [...readNotes(root)];
  /* 新的在前：看板默认看最近的决策。 */
  out.sort((a, b) => (a.date === b.date ? a.file.localeCompare(b.file) : b.date.localeCompare(a.date)));
  return out;
}

/**
 * 可见性只要求存在真实决策笔记，不要求整棵树已过门禁。
 * 找到第一篇就返回，避免四秒轮询时读完项目的数百篇正文。
 * @param {string} root 笔记根。
 * @returns {boolean} 是否有独立决策笔记。
 */
export function hasAgentNotes(root) {
  scanGeneration++;
  for (const note of readNotes(root, (name) => DATED_NOTE.test(name) && !name.endsWith('.zh.md'))) {
    if (/^# Agent Note[:：] ?\S/.test(note.body.replace(/^\uFEFF/, ''))) return true;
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
  const notes = scanNotes(root);
  const byLifecycle = {};
  const byClass = {};
  for (const note of notes) {
    byLifecycle[note.lifecycle] = (byLifecycle[note.lifecycle] ?? 0) + 1;
    byClass[note.class] = (byClass[note.class] ?? 0) + 1;
  }
  return { root: resolve(root), exists: existsSync(root), total: notes.length, byLifecycle, byClass, notes };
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
    if (existsSync(root)) anyExists = true;
    for (const note of scanRoot(root)) {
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

/**
 * 从正文里抽出一个 `## 小节` 的内容。
 *
 * **结尾哨兵必须用 `(?![\\s\\S])`，不能用 `\\s*$`。**
 * 踩过的坑（实测，代价很高）：原先写成 `(?=^##\\s|\\s*$)` 并带 `m` 标志。
 * `\\s` 包含换行符，配合 `m`（`$` 匹配行尾）后 `\\s*$` 会命中**第一行末尾**，
 * 于是惰性量词在第一个换行处就停下 —— 每个小节只抽到**第一行**。
 * 表现：看板详情页每个小节只有开头一句，用户以为模型没写完。
 * `(?![\\s\\S])` 是「后面再没有任何字符」，即真正的字符串结尾，不受 `m` 影响。
 *
 * @param {string} text 正文。
 * @param {string} pattern 小节名的正则片段（如 `Problem|问题`）。
 * @returns {string} 小节内容；没有则空串。
 */
function extractSection(text, pattern) {
  const re = new RegExp(`^##\\s+(?:${pattern})\\s*\\n+([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm');
  const match = re.exec(text);
  return match === null || match[1] === undefined ? '' : match[1].trim();
}

/** 只取正文中的行内链接；门禁单文件分发，和看板用同一组语法样本验证。 */
function relationText(text) {
  let fence = '';
  return text.split(/\r?\n/).map((line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = '';
      return '';
    }
    if (mark) { fence = mark[1]; return ''; }
    return line;
  }).join('\n').replace(/(`+)[^`\n]+\1/g, '…').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}

function* relativeLinks(text) {
  const pattern = /(?<![!\\])\[[^\]\r\n]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    const href = (match[1] ?? match[2]).split('#')[0].trim();
    if (!href.endsWith('.md') || /^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(href)) continue;
    yield href;
  }
}

/** Git 和看板 id 均用斜杠；相对路径归一后再与本篇完整 id 比较。 */
function collectLinks(text, selfId) {
  const out = new Set();
  const source = selfId.replace(/\.zh\.md$/, '.md');
  for (const href of relativeLinks(relationText(text))) {
    const target = posix.join(posix.dirname(source), href).replace(/\.zh\.md$/, '.md');
    if (target !== source) out.add(target);
  }
  return [...out];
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
  const notes = Array.isArray(root) ? buildBoardFromRoots(root).notes : scanNotes(root);
  const knownIds = new Set(notes.map((note) => note.id));
  return notes.map((note) => {
    const parts = inlineParts.get(note);
    return {
      id: note.file,
      slug: note.slug,
      lifecycle: note.lifecycle,
      cls: note.class,
      date: note.date,
      title: parts.title ?? note.slug,
      status: note.status,
      problem: parts.problem,
      decision: parts.decision,
      alternatives: parts.alternatives,
      consequences: parts.consequences,
      outLinks: parts.links.filter(id => knownIds.has(id)),
      ...(Array.isArray(root) ? { sourceRoot: note.sourceRoot, shadowedBy: note.shadowedBy, divergentRoots: note.divergentRoots } : {}),
      rawBody: note.body
    };
  });
}
