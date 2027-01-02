#!/usr/bin/env node
/**
 * Supersession 检查：新笔记必须声明它与既有笔记的关系。
 *
 * ## 为什么需要（借鉴 DSH 的硬规则）
 *
 * `deepseek-ai/deepseek-harness` 的 `.agents/notes/AGENTS.md` 第一句就是：
 *
 * > **Every new Agent Note triggers a supersession check.**
 *
 * 它要求：写新笔记前搜索活跃笔记树，判定「完全取代 / 部分取代 / 无关」，
 * 完全取代的必须在**同一个 PR** 里归档旧篇。
 *
 * 本插件原先完全没有这个机制。实测本仓库 11 篇笔记里只有 3 篇有互链 ——
 * 不是作者懒，而是**没有任何东西会提醒他去看**。笔记越多，
 * 重复的决定与已过期的结论就越多，而没有人会发现。
 *
 * ## 为什么不做成「语义判重」
 *
 * 判断「这两篇讲的是不是同一个决定」需要理解内容，做不到可靠。
 * 硬做会产出大量误报，而误报的门禁会被绕过（详见 notes-coverage 的取舍）。
 *
 * 所以这里只做**可机械验证的最低要求**：新笔记必须至少满足其一 ——
 *
 *   1. 与既有笔记有相对链接（表示它接在某个决定之后）；
 *   2. 正文声明 `Independent: <理由>`（表示确实与现有决定无关）；
 *   3. 它本身是 `proposed` / `rejected`（想法与否定阶段允许孤立，
 *      因为它们还没成为「已落地的决定」，不该被迫挂靠）。
 *
 * 第 2 条是关键设计：**它把「我查过了」变成可验证的动作**。
 * 写 `Independent:` 的人必须给出理由，而给理由这件事本身就会促使他真去查一遍。
 *
 * ## 用法
 *
 *   node tools/notes-supersession.mjs                 # 检查暂存区新增的笔记
 *   node tools/notes-supersession.mjs --range A..B    # 检查提交区间
 *
 * 退出码：0=通过；1=有新增笔记未声明关系；2=无法判定。
 */
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { posix, win32 } from 'node:path';

const CONFIG = '.agents/notes-coverage.json';

/**
 * git 输出的上限。`spawnSync` 默认 1MB，大仓库会超。
 * 取值与 notes-coverage.mjs / deepseek-harness 的 change-scope.ts 一致。
 */
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

/**
 * 跑 git 并返回 stdout。
 *
 * `maxBuffer` 显式放大：超限时 `status` 为 `null`（会走失败分支，不会假绿），
 * 但会误报「无法判定」，让门禁在大仓库上不可用。
 *
 * @param {string[]} args git 参数。
 * @param {{ strictUtf8?: boolean }} [options] 配置须在解码前校验，不能把坏字节替换成另一个目录名。
 * @returns {{ ok: boolean, out: string, err: string }} 结果。
 */
function git(args, { strictUtf8 = false } = {}) {
  const result = spawnSync('git', args, {
    cwd: process.cwd(),
    encoding: strictUtf8 ? 'buffer' : 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_OUTPUT
  });
  if (strictUtf8 && result.status === 0 && !isUtf8(result.stdout)) {
    return { ok: false, out: '', err: '不是合法的 UTF-8' };
  }
  return {
    ok: result.status === 0,
    out: String(result.stdout ?? ''),
    err: String(result.stderr ?? '')
  };
}

/** 配置和笔记都只认索引或提交区间右端。保留非普通条目，区分配置缺失与不能读取。 */
function snapshotFiles(revision, paths) {
  const args = revision ? ['ls-tree', '-rz', '--full-tree', revision] : ['ls-files', '--stage', '-z', '--full-name'];
  const result = git(['-C', repoRoot, '--literal-pathspecs', ...args, '--', ...paths]);
  if (!result.ok) throw new Error(result.err || '无法读取快照清单');
  const files = new Map();
  for (const record of result.out.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, second, third] = record.slice(0, tab).split(' ');
    const regular = /^100(?:644|755)$/.test(mode) && (revision ? second === 'blob' : third === '0');
    files.set(record.slice(tab + 1), regular ? (revision ? third : second) : undefined);
  }
  return files;
}

function readBlob(path, oid) {
  const blob = git(['cat-file', 'blob', oid], { strictUtf8: path === CONFIG });
  if (!blob.ok) throw new Error(`无法读取 ${path}：${blob.err}`);
  return blob.out;
}

function noteSnapshot(revision, noteDirs) {
  const files = snapshotFiles(revision, noteDirs);
  const texts = new Map();
  return (path) => {
    const oid = files.get(path);
    if (!oid) return undefined;
    if (!texts.has(oid)) texts.set(oid, readBlob(path, oid));
    return texts.get(oid);
  };
}

/** 指向普通说明文档不算关系；正文完整格式由三道笔记门禁另验。 */
const NOTE_PATH = /^(?:implemented|proposed|rejected|archived)\/(?:feature|bug-fix|simplification|architecture|process|testing)\/\d{4}-\d{2}-\d{2}-[^/]+\.md$/;
function relativeToNotes(path, dir) {
  const prefix = dir === '.' ? '' : dir + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : '';
}

function isTarget(path, noteDirs) {
  return noteDirs.some(dir => NOTE_PATH.test(relativeToNotes(path, dir)));
}

/**
 * 从 `git diff --name-status -z` 的 NUL 分隔输出解析出「新增」的文件路径。
 *
 * 只关心 A（新增）：修改既有笔记不需要再做 supersession 检查 ——
 * 它本来就有归属。
 *
 * ## 为什么必须用 -z
 *
 * 不带 `-z` 时 git 会把非 ASCII 路径转义成 `"lib/\344\270\255..."` 并加引号，
 * 于是 `endsWith('.md')` 之类的判断会失败 ⇒ 中文文件名的笔记**静默逃检**。
 * 这是实测发现的真缺陷（在 notes-coverage 里同源），不是理论风险。
 *
 * `-z` 的记录格式：`状态\0路径\0`（改名是 `R100\0旧\0新\0`）。
 *
 * @param {string} text NUL 分隔的原始输出。
 * @returns {string[]} 新增文件路径。
 */
function addedPathsZ(text) {
  const records = text.split('\u0000').filter((entry) => entry !== '');
  const out = [];
  let index = 0;
  while (index < records.length) {
    const status = records[index];
    index += 1;
    if (status.startsWith('R') || status.startsWith('C')) {
      /* 改名/复制：旧路径跳过，取新路径。改名不算「新增笔记」——
         它本来就有归属，不该触发 supersession 检查。 */
      index += 2;
      continue;
    }
    if (index < records.length) {
      if (status.startsWith('A')) out.push(records[index]);
      index += 1;
    }
  }
  return out;
}

/**
 * 仅配置缺失或未指定 noteDirs 才用默认根。沿用覆盖门禁四项的类型约束；
 * 空目录列表或越出仓库的路径会使所有新笔记都被漏掉，不能当作合规。
 */
function loadNoteDirs(revision) {
  const files = snapshotFiles(revision, [CONFIG]);
  const oid = files.get(CONFIG);
  if (files.size && !oid) throw new Error('配置必须是已合并的普通文件');
  const raw = oid ? JSON.parse(readBlob(CONFIG, oid)) : {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('配置必须是 JSON 对象');
  for (const key of ['sourceDirs', 'exemptFiles', 'managedFiles', 'noteDirs']) {
    const values = raw[key];
    if (values !== undefined && (!Array.isArray(values) || values.some(v => typeof v !== 'string'))) {
      throw new Error(`${key} 必须是字符串数组`);
    }
  }
  const dirs = raw.noteDirs ?? ['.agents/notes'];
  if (!dirs.length) throw new Error('noteDirs 不能为空数组');
  return dirs.map(dir => {
    const root = posix.normalize(dir.replaceAll('\\', '/')).replace(/\/$/, '');
    if (!dir.trim() || dir.includes('\0') || win32.isAbsolute(dir) || root === '..' || root.startsWith('../')) {
      throw new Error('noteDirs 必须指定非空的仓库相对目录');
    }
    return root;
  });
}

/**
 * 判断一个路径是不是笔记文件。
 *
 * @param {string} path 仓库相对路径。
 * @param {string[]} noteDirs 笔记目录。
 * @returns {boolean} 是否笔记。
 */
function isNote(path, noteDirs) {
  if (!path.endsWith('.md') || path.endsWith('.zh.md')) return false;
  return noteDirs.some(dir => {
    const rel = relativeToNotes(path, dir);
    // 根层是说明区。生命周期仅排除约定的目录说明，不按文件名猜测其余新增项。
    if (!rel.includes('/') || rel === 'archived/AGENTS.md') return false;
    return !/^(?:implemented|proposed|rejected)\/(?:AGENTS|CLAUDE)\.md$/.test(rel);
  });
}

/**
 * 判断笔记是否处于「还没落地」的阶段。
 *
 * `proposed` 是想法、`rejected` 是否定 —— 两者都还没成为已落地的决定，
 * 不该被迫挂靠到既有笔记上。
 *
 * @param {string} path 仓库相对路径。
 * @param {string[]} noteDirs 笔记目录；只按根下的生命周期判定。
 * @returns {boolean} 是否豁免。
 */
function isDraft(path, noteDirs) {
  return noteDirs.some(dir => /^(?:proposed|rejected)\//.test(relativeToNotes(path, dir)));
}

/** 只取正文中的行内链接；门禁单文件分发，和看板用同一组语法样本验证。 */
function relationText(text) {
  const quote = /^ {0,3}>[ \t]?/;
  const item = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?: {1,4}(?! )|[ \t])/;
  const containers = []; // 从外到内：引文记 >，列表记相对父层的续行缩进。
  let fence;
  const prose = text.split(/\r\n?|\n/).map((line) => {
    // 续行先匹配已有容器。列表可跨空行；离开引文或列表时，未闭合的围栏也随之结束。
    let content = line;
    let level = 0;
    for (const prefix of containers) {
      if (prefix === '>') {
        const marker = quote.exec(content);
        if (!marker) break;
        content = content.slice(marker[0].length);
      } else if (content.startsWith(prefix)) {
        content = content.slice(prefix.length);
      } else if (content.trim()) break;
      level += 1;
    }
    if (level < containers.length) {
      containers.length = level;
      fence = undefined;
    }

    // `- >` 与 `> -` 的续行不同。围栏中的标记只是示例，不能再开启容器。
    while (!fence) {
      const quoted = quote.exec(content);
      const marker = quoted ?? item.exec(content);
      if (!marker) break;
      containers.push(quoted ? '>' : ' '.repeat(marker[0].length));
      content = content.slice(marker[0].length);
    }
    if (!content.trim()) return ''; // 引文中的空行也必须截断跨行的行内代码。
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = undefined;
      return '';
    }
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fence = mark[1];
      return '';
    }
    if (/^(?: {4}| {0,3}\t)/.test(content)) return '';
    // 只为判断代码区拆标记，不能把引文或列表里的 Independent: 提升为正文声明。
    return line;
  }).join('\n');
  // 行内代码按等长反引号配对，允许折行但不跨空行。按出现顺序处理，避免把 `<!--` 当成注释。
  const spans = /<!--[\s\S]*?(?:-->|$)|(?<![\\`])(?:\\\\)*(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/g;
  return prose.replace(spans, (_, ticks) => ticks ? '…' : '');
}

function escaped(text, index) {
  let start = index;
  while (text[start - 1] === '\\') start -= 1;
  return (index - start) % 2 === 1;
}

function* relativeLinks(text) {
  // 普通目标可含单层成对括号，文件名里的右括号不是链接的结束符。
  const pattern = /\[(?:\\.|[^\]\\\r\n])*\]\(\s*(?:<([^>\r\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+"[^"]*")?\s*\)/g;
  for (const match of text.matchAll(pattern)) {
    const i = match.index;
    if (escaped(text, i) || (text[i - 1] === '!' && !escaped(text, i - 1))) continue;
    // 先去除 URL 的查询和锚点，再解码一次；解码出的绝对路径、协议也不能充当相对链接。
    let href;
    try {
      href = decodeURIComponent((match[1] ?? match[2]).split(/[?#]/, 1)[0]);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      continue;
    }
    if (!href.endsWith('.md') || /^(?:[a-z][a-z\d+.-]*:|\/)|[\\\x00-\x1f]/i.test(href)) continue;
    yield href;
  }
}

/** 针对同一快照解析源和目标；同批新增的两篇也可以互相引用。 */
function declaresRelation(readNote, path) {
  const raw = readNote(path);
  if (raw === undefined) return { ok: false, reason: '快照中不是普通文件' };
  const text = relationText(raw);
  const source = path.replace(/\.zh\.md$/, '.md');
  for (const href of relativeLinks(text)) {
    // 译文不是独立笔记：自链、路径和标题都按同一快照里的主篇判断。
    const target = posix.join(posix.dirname(source), href).replace(/\.zh\.md$/, '.md');
    if (target === source || !isTarget(target, noteDirs)) continue;
    if (/^\uFEFF?# Agent Note[:：][ \t]*\S/.test(readNote(target) ?? '')) {
      return { ok: true, reason: `引用 ${target}` };
    }
  }

  /* ② 显式声明独立。
     正则里的 `\S` 已保证「冒号后至少有一个非空白字符」——
     所以 `Independent:` 或 `Independent:   ` 不会匹配，自然落到「未声明」。
     这里不再额外做 trim 检查：实测确认那是死代码（永远走不到），
     而死代码会让人误以为它在守着什么。故障注入时它没被执行到，
     正是「测试在测别的东西」的证据。 */
  const independent = /^Independent:[ \t]*(\S.*)$/m.exec(text);
  if (independent !== null) {
    return { ok: true, reason: `声明独立 —— ${independent[1].trim()}` };
  }

  return { ok: false, reason: '既没有指向既有笔记的相对链接，也没有 Independent: 声明' };
}

const argv = process.argv.slice(2);
const rangeFlag = argv.indexOf('--range');
const rangeValue = rangeFlag >= 0 ? argv[rangeFlag + 1] : undefined;
const envBase = process.env.NOTES_SUPERSESSION_BASE;
const range = rangeValue ?? envBase;

const repoRootResult = git(['rev-parse', '--show-toplevel']);
if (!repoRootResult.ok) {
  console.error('✖ 当前目录不是 git 仓库，无法做 supersession 检查。退出码 2。');
  process.exit(2);
}
const repoRoot = repoRootResult.out.trim();

/**
 * 跑 `git diff` 并返回新增文件路径。
 *
 * 与 notes-coverage.mjs 用同一套防御性 flag —— 理由见那里的注释。
 * 最关键的是 `-z`：不带它时中文路径会被转义，导致笔记静默逃检。
 *
 * @param {string[]} args diff 的其余参数。
 * @returns {{ ok: boolean, files: string[] | undefined, err: string }} 路径列表。
 */
function diffAdded(args) {
  const result = git([
    '-C', repoRoot, 'diff', // diff.relative 会滤掉调用目录以外的新增路径。
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--ignore-submodules=none',
    '--name-status',
    '-z',
    ...args,
    '--'
  ]);
  if (!result.ok) return { ok: false, files: undefined, err: result.err };
  return { ok: true, files: addedPathsZ(result.out), err: '' };
}

let added;
let label;
let revision;
if (typeof range === 'string' && range !== '') {
  const spec = range.includes('..') ? range : `${range}..HEAD`;
  revision = spec.split(/\.{2,3}/).at(-1) || 'HEAD';
  const result = diffAdded(['--diff-filter=A', spec]);
  if (!result.ok) {
    console.error('✖ 无法读取提交区间，本次检查无效。退出码 2。');
    console.error(`  ${result.err.trim()}`);
    process.exit(2);
  }
  added = result.files;
  label = spec;
} else {
  const result = diffAdded(['--cached', '--diff-filter=A']);
  if (!result.ok) {
    console.error('✖ 无法读取暂存区，本次检查无效。退出码 2。');
    console.error(`  ${result.err.trim()}`);
    process.exit(2);
  }
  added = result.files;
  label = '暂存区';
}

let noteDirs;
try {
  noteDirs = loadNoteDirs(revision);
} catch (error) {
  const reason = error instanceof SyntaxError ? '不是合法的 JSON' : error.message;
  console.error(`✖ 无法读取${label}的配置 ${CONFIG}，本次检查无效：${reason}`);
  process.exit(2);
}

const newNotes = added.filter((path) => isNote(path, noteDirs));
const pending = newNotes.filter((path) => !isDraft(path, noteDirs));

if (pending.length === 0) {
  if (newNotes.length === 0) {
    console.log(`supersession 检查通过（${label}）：没有新增笔记。`);
  } else {
    console.log(
      `supersession 检查通过（${label}）：${newNotes.length} 篇新增笔记都在 proposed/rejected，`
      + '尚未成为已落地的决定，不要求挂靠。'
    );
  }
  process.exit(0);
}

const failures = [];
try {
  const readNote = noteSnapshot(revision, noteDirs);
  for (const path of pending) {
    const verdict = declaresRelation(readNote, path);
    if (!verdict.ok) failures.push({ path, reason: verdict.reason });
  }
} catch (error) {
  console.error(`✖ 无法读取${label}的笔记，本次检查无效：${error.message}`);
  process.exit(2);
}

if (failures.length === 0) {
  console.log(`supersession 检查通过（${label}）：${pending.length} 篇新笔记都声明了与既有笔记的关系。`);
  process.exit(0);
}

console.error('✖ 有新增笔记没有声明它与既有笔记的关系。');
console.error('');
console.error(`  检查范围：${label}`);
for (const failure of failures) {
  console.error(`    ${failure.path}`);
  console.error(`        ${failure.reason}`);
}
console.error('');
console.error('写新笔记前要先查既有笔记树，判定是「完全取代 / 部分取代 / 无关」。');
console.error('（这条规则借鉴 deepseek-harness 的 .agents/notes/AGENTS.md：');
console.error('  Every new Agent Note triggers a supersession check.）');
console.error('');
console.error('三种做法，任选其一：');
console.error('');
console.error('  ① 部分取代 / 相关：在正文里用相对链接指向它');
console.error('     [../bug-fix/2026-01-01-old.md](../bug-fix/2026-01-01-old.md)');
console.error('');
console.error('  ② 完全取代：同样加链接，并在旧笔记里注明已被本篇取代');
console.error('');
console.error('  ③ 确实无关：在正文里加一行');
console.error('     Independent: <为什么它与现有决定无关>');
console.error('');
console.error('查既有笔记：');
console.error('  rg --hidden --glob "!.agents/notes/archived/**" "<机制名或关键词>" .agents/notes/');
process.exit(1);
