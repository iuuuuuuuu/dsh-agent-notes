/** 看板与检索共用的 Markdown 事实；只保留文本与目标，不把语法树存进索引。 */
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { SOURCE } from './source-path.js';

// 插件入口、会话探测和空树不依赖解析器；读取正文时同步加载已声明的运行时依赖。
const require = createRequire(import.meta.url);
let fromMarkdown;

const SECTION_NAMES = [
  ['problem', '问题'], ['decision', '决定', '决策'], ['proposal', '提议', '方案', '提案'],
  ['acceptance criteria', '验收标准', '验收条件', '接受标准'], ['risks', '风险'],
  ['alternatives', 'alternatives considered'],
  ['consequences', '后果', '影响', '结果', '结果与代价', '影响与验证', '后果与边界']
];

function sectionKind(name) {
  const base = name.replace(/[（(].*$/, '').trimEnd();
  if (/^.{0,8}?(?:替代方案|备选(?:方案)?|其他做法)$/u.test(base)) return 'alternatives';
  return SECTION_NAMES.find(names => names.includes(base))?.[0];
}

/** 精确小节名优先。提案不是决定的别名，只有提议阶段缺决定时才兼容显示提案。 */
export function sectionText(sections, name, note) {
  const key = name.trim().toLowerCase();
  if (sections.has(key)) return sections.get(key);
  const kind = sectionKind(key);
  if (!kind) return undefined;
  for (const [title, body] of sections) {
    if (sectionKind(title) === kind) return body;
  }
  if (kind !== 'decision') return undefined;
  if (note?.lifecycle === 'proposed') return sectionText(sections, 'proposal');
  if (note?.lifecycle === 'rejected') return /^(?:rejected|已否决)\s*—\s*(.+)$/i.exec(note.status)?.[1];
}

function headingTitle(raw, node) {
  const first = node.children[0];
  return first ? raw.slice(first.position.start.offset, node.children.at(-1).position.end.offset).trim() : '';
}

function readSections(raw, tree) {
  const headings = tree.children.filter(node => node.type === 'heading' && node.depth === 2);
  const names = headings.map(node => headingTitle(raw, node));
  const sections = new Map();
  for (const [i, node] of headings.entries()) {
    const key = names[i].toLowerCase();
    if (sections.has(key)) continue;
    const end = headings[i + 1]?.position.start.offset ?? raw.length;
    // 标题后只跳过完整的空行。首个内容行的空格或制表符可能是代码、列表的缩进。
    const body = raw.slice(node.position.end.offset, end).trimEnd();
    sections.set(key, body.replace(/^\s*[\r\n]/, ''));
  }
  const h1 = tree.children.find(node => node.type === 'heading' && node.depth === 1);
  const title = h1 ? headingTitle(raw, h1) : '';
  let status = '';
  for (const node of tree.children) {
    if (node === headings[0]) break;
    if (node.type !== 'paragraph') continue;
    const line = raw.slice(node.position.start.offset, node.position.end.offset);
    const match = /^(?:Status|状态)[:：]([^\r\n]*)/.exec(line);
    if (match) { status = match[1].trim(); break; }
  }
  return { title, status, headings: names, sections };
}

/** 先去查询和锚点，再解码一次；坏编码、协议、绝对路径和反斜杠不构成相对链接。 */
function relativeTarget(url) {
  if (!url) return undefined;
  let target;
  try { target = decodeURIComponent(url.split(/[?#]/, 1)[0]); }
  catch (error) { if (error instanceof URIError) return undefined; throw error; }
  if (!target || /^(?:[a-z][a-z\d+.-]*:|\/)|[\\\x00-\x1f]/i.test(target)) return undefined;
  return target;
}

// 普通正文只取带目录的路径。连同常见运行器和选项一起匹配，避免把脚本参数拆成独立引用。
// 预加载选项还占用下一个参数；等号形式和不带值的开关仍只占一项。
// 选项与参数都止于中文句读，不能把下一句的路径当作无入口命令的脚本。
const COMMAND_WORD = String.raw`[^\s，。；、]+`;
const PRELOAD = String.raw`(?:--import|--require|-r)[ \t]+(?!-)${COMMAND_WORD}`;
const JS_RUNNER = String.raw`(?:node|tsx|ts-node|bun)(?:[ \t]+(?:${PRELOAD}|-${COMMAND_WORD}))*`;
const SCRIPT_PREFIX = String.raw`(?:${JS_RUNNER}|(?:python3?|bash|sh|deno run|go run)(?:[ \t]+-${COMMAND_WORD})*)[ \t]+`;
// 目录和文件名允许 Unicode，扩展名止于句点或相邻中文之前；是否源码仍由 SOURCE 判断。
const FILE_TOKEN = String.raw`[\p{L}\p{M}\p{N}_.-]+/[\p{L}\p{M}\p{N}_./-]*\.[a-z]+`;
const TEXT_PATH = new RegExp(String.raw`(?:^|[\s(（，：、；])(${SCRIPT_PREFIX})?(${FILE_TOKEN})\.*(?![\w./-])`, 'giu');

function readReferences(raw, tree, id) {
  const self = id.replace(/\.zh\.md$/, '.md');
  const links = new Set();
  const relations = [];
  const citations = [];
  const definitions = new Map();
  const used = new Set();

  function cite(value, link = false) {
    if (!link) value = value.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '');
    if (SOURCE.test(value)) citations.push({ value, link });
  }

  // “和”可以在文件名里。仅当左侧是带目录的源码、右侧另起目录时才拆开。
  function citeText(token, script) {
    const lastSlash = token.lastIndexOf('/');
    let start = 0;
    for (const { index } of token.matchAll(/和(?!\/)/g)) {
      if (index >= lastSlash) break;
      const left = token.slice(start, index);
      if (!SOURCE.test(left) || !left.includes('/')) continue;
      if (!script) cite(left);
      script = false; // 运行器只修饰首个路径。
      start = index + 1;
    }
    if (!script) cite(token.slice(start));
  }

  function relate(node, target) {
    const other = posix.join(posix.dirname(self), target).replace(/\.zh\.md$/, '.md');
    if (other === self || other.startsWith('../')) return;
    links.add(other);
    const from = node.position.start.offset;
    const to = node.position.end.offset;
    const label = node.children.map(child => child.value ?? '').join(' ');
    const line = [raw.slice(Math.max(0, from - 70), from).split('\n').pop(), label, raw.slice(to, to + 70).split('\n')[0]].join(' ');
    if (/取代|替代|替换|废止|supersed|replaces?/i.test(line)) relations.push({ kind: 'supersession', id: other });
    if (/冲突|相反|矛盾|conflicts?|contradicts?/i.test(line)) relations.push({ kind: 'conflict', id: other });
  }

  function visit(node) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'linkReference') { used.add(node.identifier); return; }
    if (node.type === 'link') {
      const target = relativeTarget(node.url);
      if (target?.endsWith('.md')) relate(node, target);
      else if (target) cite(target, true);
      return; // 显示文字（包括行内代码）不是目标，外链或无效目标也不例外。
    }
    if (node.type === 'inlineCode') cite(node.value);
    if (node.type === 'text' && node.value.includes('/')) {
      for (const [, runner, token] of node.value.matchAll(TEXT_PATH)) citeText(token, Boolean(runner));
    }
    for (const child of node.children ?? []) visit(child);
  }
  visit(tree);
  // 参考式能提供源码证据；正式笔记关系与单文件门禁一致，只认行内式。
  for (const key of used) {
    const target = relativeTarget(definitions.get(key));
    if (target) cite(target, true);
  }
  return { links: [...links], relations, citations };
}

export function parseNoteMarkdown(body, id) {
  fromMarkdown ??= require('mdast-util-from-markdown').fromMarkdown;
  // mdast 的原文偏移不含 BOM。分节切片与解析器传入同一字符串，原始正文（含 CRLF）不动。
  const raw = body.replace(/^\uFEFF/, '');
  const tree = fromMarkdown(raw);
  const parts = readSections(raw, tree);
  if (id === undefined) return parts;
  return { body, id, ...parts, ...readReferences(raw, tree, id) };
}
