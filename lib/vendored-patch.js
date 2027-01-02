/**
 * vendored 门禁脚本的**执行期补丁**。
 *
 * ## 为什么不直接改 `skills/agent-notes/` 里的文件
 *
 * 那是上游副本，`tools/verify-plugin.mjs` 会用哈希比对拦手改（AGENTS.md 硬约束 3）。
 * 但上游的格式门禁有个**会把合法笔记判红**的缺陷，而它已经在一个真实项目里
 * 造成了实际损失（sourin-flutter-spike，2026-10-22）—— 详见
 * `.agents/notes/implemented/bug-fix/2026-10-24-format-gate-masks-inline-code-as-comment.md`。
 *
 * 所以补丁落在**执行期的临时副本**上：磁盘上的 vendored 字节不变（哈希门禁照旧通过），
 * 真正被 Node 执行的是一份修正过的副本。
 *
 * ## 纪律
 *
 * - **锚点必须成组匹配**。只插入调用会引用不存在的辅助函数。更新、项目分发和
 *   执行共用 `patchVendoredScript` 的失败原因，不能写入或执行未经确认的脚本。
 * - 格式门禁只改示例与注释蒙版，树门禁只改链接目标解析。必填标题、目录结构、
 *   链接检查范围和文件是否存在仍由上游脚本判定。
 *
 * ## 为什么用单引号数组拼源码，而不是模板字符串
 *
 * 补丁里的代码本身含**反引号**（行内代码围栏）与 **HTML 注释字面量**。
 * 放进模板字符串会与反引号打架（一次实测：模板被提前闭合，剩下的代码里出现
 * 裸 HTML 注释开头，Node 直接报 `HTML comments are not allowed in modules`）。
 * 用 `'…'` 逐行拼接则完全不用转义这两样。
 */

/** 行内代码遮蔽的两个辅助函数（多行源码，逐行拼接以免转义地狱）。 */
const INLINE_CODE_HELPERS = [
  '/**',
  ' * 判断某个位置的反引号是否被反斜杠转义。',
  ' *',
  ' * @param {string} line 行文本。',
  ' * @param {number} index 反引号位置。',
  ' * @returns {boolean} 是否被转义（前面有奇数个反斜杠）。',
  ' */',
  'function isEscaped(line: string, index: number): boolean {',
  '  let backslashes = 0;',
  '  let i = index - 1;',
  '  while (i >= 0 && line[i] === "\\\\") { backslashes += 1; i -= 1; }',
  '  return backslashes % 2 === 1;',
  '}',
  '',
  '/**',
  ' * 把行内代码抹成**等长空格**，保留其余字符的位置。',
  ' *',
  ' * 为什么必须等长：后面要用 indexOf 比较 HTML 注释开头与结尾的先后关系，',
  ' * 长度一变，同一行的相对顺序判断就可能翻车。',
  ' *',
  ' * 未闭合的反引号按字面处理（与 Markdown 一致），不吞掉本行其余内容；',
  ' * 被转义的反引号也不当作围栏开始。',
  ' *',
  ' * @param {string} line 单行文本。',
  ' * @returns {string} 等长的遮蔽结果。',
  ' */',
  'function blankInlineCode(line: string): string {',
  '  let out = "";',
  '  let i = 0;',
  '  while (i < line.length) {',
  '    if (line[i] !== "`") { out += line[i]; i += 1; continue; }',
  '    if (isEscaped(line, i)) { out += "`"; i += 1; continue; }',
  '    let ticks = 0;',
  '    while (line[i + ticks] === "`") ticks += 1;',
  '    const fence = "`".repeat(ticks);',
  '    let close = -1;',
  '    let probe = i + ticks;',
  '    while (probe < line.length) {',
  '      const at = line.indexOf(fence, probe);',
  '      if (at === -1) break;',
  '      if (!isEscaped(line, at)) { close = at; break; }',
  '      probe = at + ticks;',
  '    }',
  '    if (close === -1) { out += line.slice(i, i + ticks); i += ticks; continue; }',
  '    out += " ".repeat(close + ticks - i);',
  '    i = close + ticks;',
  '  }',
  '  return out;',
  '}',
  ''
].join('\n');

/** 围栏和注释共用状态机；原版与上一版的围栏段相同，不能单独猜测其中一行。 */
const FENCE_ANCHOR = [
  '  let inFence = false;',
  '  let inComment = false;',
  '  for (let i = 0; i < lines.length; i++) {',
  '    const l = lines[i];',
  '    fenced[i] = inFence;',
  '    commented[i] = inComment;',
  '    // A fence opens/closes only on its own line (≤3 leading spaces); fence',
  '    // mentions inside inline code or prose never toggle state.',
  '    if (!inComment && /^\\s{0,3}```/.test(l)) {',
  '      fenced[i] = true;',
  '      inFence = !inFence;',
  '    } else if (inFence) {',
  '      fenced[i] = true;',
  '    }',
  '    // Fence interiors are opaque: a `<!--` in a HTML/JSX sample must not',
  '    // leak the comment mask past the closing fence.'
];

const FENCE_REPLACEMENT = [
  '  let fence = "";',
  '  let inComment = false;',
  '  for (let i = 0; i < lines.length; i++) {',
  '    const l = lines[i];',
  '    commented[i] = inComment;',
  '    // 记住开启标记；结束行本身也属于代码块。',
  '    let inFence = fence !== "";',
  '    const mark = inComment ? null : /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);',
  '    if (mark) {',
  '      const [, run, rest] = mark;',
  '      if (fence) {',
  '        if (run.startsWith(fence) && /^[ \\t]*$/.test(rest)) fence = "";',
  '      } else if (run[0] === "~" || !rest.includes("`")) {',
  '        fence = run;',
  '        inFence = true;',
  '      }',
  '    }',
  '    fenced[i] = inFence;'
];

/** 上游「找注释边界」那三行（锚点必须与 vendored 文件逐字一致）。 */
const MASK_ANCHOR = [
  '    if (inFence) continue;',
  '    const openIdx = inComment ? -1 : l.indexOf("<!--");',
  '    const closeIdx = l.indexOf("-->");'
];

/** 修正后的同一段。 */
const MASK_REPLACEMENT = [
  '    if (inFence) continue;',
  '    // 行内代码里的注释标记是展示语法，不该改变状态机。',
  '    const scan = blankInlineCode(l);',
  '    const openIdx = inComment ? -1 : scan.indexOf("<!--");',
  '    // 已经在注释里时反引号没有 Markdown 语义：必须用原始行找结尾标记，',
  '    // 否则恰好写在行内代码里的结尾标记会被抹掉，注释一路吃到文末。',
  '    const closeIdx = (inComment ? l : scan).indexOf("-->");'
];

/** 辅助函数的插入锚点：`maskSource` 定义之前。 */
const HELPERS_ANCHOR = 'function maskSource(raw: string): MaskedSource {';

// 已知锚点都从行首（含缩进）开始。原文唯一命中仍可能只是注释里的旧实现：
// 拒绝同行前缀（如 //）和此前未闭合的 /*，保持核验和替换指向同一处原文。
function onceOutsideComments(source, part) {
  const index = source.indexOf(part);
  if (index === -1 || index !== source.lastIndexOf(part)) return false;
  const before = source.slice(0, index);
  if (before && !before.endsWith('\n')) return false;
  const open = before.lastIndexOf('/*');
  return open === -1 || before.includes('*/', open + 2);
}

/** 目录门禁检查链接指向的实有文件，不判断笔记关系，也不把译文替换为主篇。 */
function patchTreeLinks(source) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  // 先识别尖括号或单层配对括号。最后一支保留上游原有的检查范围，不能悄悄跳过旧写法。
  const pattern = 'const LINK_REGEX = /\\[([^\\]]+)\\]\\(([^)]+)\\)/g;';
  const balanced = 'const LINK_REGEX = /\\[([^\\]]+)\\]\\((<[^>\\r\\n]+>|(?:[^()\\r\\n]|\\([^()\\r\\n]*\\))+?|[^)]+)(?:[ \\t]+"[^"\\r\\n]*")?\\)/g;';
  const target = [
    '    // Strip anchor fragment if present',
    '    const fileTarget = rawTarget.split("#")[0];',
    '    if (!fileTarget) continue;'
  ].join(eol);
  const decoded = [
    '    // Strip query and fragment before decoding the path exactly once.',
    '    let fileTarget: string;',
    '    try {',
    '      fileTarget = decodeURIComponent(rawTarget.split(/[?#]/, 1)[0]);',
    '    } catch (error) {',
    '      if (!(error instanceof URIError)) throw error;',
    '      errors.push(`link: ${note.rel} -> "${rawTarget}" invalid URL encoding`);',
    '      continue;',
    '    }',
    '    if (!fileTarget) continue;'
  ].join(eol);
  const has = part => onceOutsideComments(source, part);
  if (has(balanced) && has(decoded) && !source.includes(pattern) && !source.includes(target)) {
    return { code: source, applied: [], missed: [] };
  }
  if (!has(pattern) || !has(target) || source.includes(balanced) || source.includes(decoded)) {
    return { code: source, applied: [], missed: ['tree link pattern and path decoding'] };
  }
  // 之前分发的树脚本就是上游原文。只用整份原文辨认项目里的 LF / CRLF 副本。
  return { code: source.replace(pattern, balanced).replace(target, decoded),
    previous: source, applied: ['relative link destinations'], missed: [] };
}

/**
 * 只遮蔽围栏与注释区域；行内代码里的演示标记不参与判断。
 *
 * @param {string} source 原始脚本源码。
 * @returns {{ code: string, previous?: string, applied: string[], missed: string[] }} 补丁结果。
 */
function patchFormatMasking(source) {
  // CRLF 检出的入口也要完整匹配，状态机只接受原文、上一版或本版三种组合。
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const helpers = INLINE_CODE_HELPERS.replaceAll('\n', eol);
  // 整段唯一不代表注释段也唯一；残留半段旧实现仍要拒绝。
  const rawScan = MASK_ANCHOR.join(eol);
  const fixedScan = MASK_REPLACEMENT.join(eol);
  const mask = [...FENCE_ANCHOR, rawScan].join(eol);
  const legacy = [...FENCE_ANCHOR, fixedScan].join(eol);
  const replacement = [...FENCE_REPLACEMENT, fixedScan].join(eol);
  const definition = onceOutsideComments(source, HELPERS_ANCHOR);
  if (definition && onceOutsideComments(source, helpers) && onceOutsideComments(source, fixedScan) && !source.includes(rawScan)) {
    if (onceOutsideComments(source, replacement)) {
      return { code: source, applied: [], missed: [] };
    }
    if (onceOutsideComments(source, legacy)) {
      return { code: source.replace(legacy, replacement), applied: ['code fence mask'], missed: [] };
    }
  }

  const missed = [];
  if (!definition || /\bfunction\s+(?:isEscaped|blankInlineCode)\s*\(/.test(source)) {
    missed.push('helpers anchor (maskSource definition)');
  }
  if (!onceOutsideComments(source, mask) || !onceOutsideComments(source, rawScan) || source.includes(fixedScan)) {
    missed.push('mask anchor (fence/openIdx/closeIdx)');
  }
  if (missed.length) return { code: source, applied: [], missed };

  // 从同一份上游原文重现旧生成物，项目同步只能按整份文件辨认，不能凭局部锚点覆盖。
  const previous = source.replace(HELPERS_ANCHOR, `${helpers}${eol}${HELPERS_ANCHOR}`)
    .replace(mask, legacy);
  return { code: previous.replace(legacy, replacement), previous,
    applied: ['inline-code helpers', 'comment and fence mask state machine'], missed };
}

/**
 * 需要打补丁的脚本：文件名 → 补丁函数。
 *
 * **只放「执行期必须修正」的那些**。能用解释说明解决的不要写进这里 ——
 * 每加一条就多一处与上游漂移的风险。
 */
export const VENDORED_PATCHES = Object.freeze({
  'verify-agent-note-tree.ts': patchTreeLinks,
  'verify-agent-note-format.ts': patchFormatMasking
});

/**
 * 按文件名决定是否给源码打补丁。
 *
 * @param {string} fileName 脚本文件名。
 * @param {string} source 源码。
 * @returns {{ code: string, previous?: string, applied: string[], missed: string[], reason?: string }} 有 reason 时拒绝使用原文。
 */
export function patchVendoredScript(fileName, source) {
  if (!needsPatchCopy(fileName)) return { code: source, applied: [], missed: [] };
  const result = VENDORED_PATCHES[fileName](source);
  if (!result.missed.length) return result;
  const reason = `${fileName} 补丁未命中（${result.missed.join('；')}），请升级插件后重试`;
  return { ...result, reason };
}

/**
 * 这个脚本是否需要「复制到临时目录再打补丁」。
 *
 * @param {string} fileName 脚本文件名。
 * @returns {boolean} true 表示需要复制。
 */
export function needsPatchCopy(fileName) {
  return Object.hasOwn(VENDORED_PATCHES, fileName);
}
