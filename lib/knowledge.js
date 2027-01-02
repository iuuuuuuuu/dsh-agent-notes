/** 只查询单个工作树。不把模型输入拼成读取路径，也不另存正文或维护第二份索引。 */
import { lstatSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { buildInlineData, readInlineNote } from './board.js';
import { CLASSES, LIFECYCLES } from './notes.js';
import { diagnose, inspectMarkdown, sectionText } from './health.js';
import { sourcePath } from './source-path.js';

function checkRoot(root, repoRoot) {
  // root 可以是显式配置的独立目录。仓库内的默认根不能经 .agents 等符号链接越界。
  const rel = relative(repoRoot, root);
  let dir = repoRoot;
  const parts = isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) ? [root] : rel.split(sep);
  for (const part of parts) {
    dir = isAbsolute(part) ? part : join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) return '笔记根及其仓库内上级必须是普通目录，不能是符号链接。';
  }
  for (const lifecycle of LIFECYCLES) {
    if (lstatSync(join(root, lifecycle), { throwIfNoEntry: false })?.isSymbolicLink()) {
      return '笔记生命周期目录不能是符号链接。';
    }
  }
}

function summary({ id, title, lifecycle, cls, date }) {
  return { id, title: title.slice(0, 160), lifecycle, cls, date };
}

function page(action, rows, { offset = 0, limit }) {
  const reading = action === 'read';
  const size = Math.min(limit ?? (reading ? 4000 : 10), reading ? 12000 : 50);
  const end = offset + size;
  return {
    ok: true, action, total: rows.length, offset, limit: size, nextOffset: end < rows.length ? end : null,
    [reading ? 'content' : 'items']: rows.slice(offset, end)
  };
}

// 仅取文件主名中的特征词；目录名、扩展名、公共入口不构成关联证据。
const GENERIC = new Set(['index', 'main', 'test', 'tests', 'spec', 'types', 'utils', 'common', 'config',
  'package', 'readme', 'default', 'shared', 'helper', 'helpers', 'client', 'server', 'style', 'styles']);

function fileHints(files) {
  const names = [...new Set(files.map(file => basename(file)))];
  const hints = new Set();
  for (const name of names) {
    const stem = name.replace(/\.[^.]*$/, '').replace(/\.(?:spec|test)$/, '').toLowerCase();
    if ((stem.length >= 4 || /\p{Script=Han}{2}/u.test(stem)) && !GENERIC.has(stem)) hints.add(stem);
  }
  return { names, hints, paths: new Set(files) };
}

function rank(note, terms, files, location) {
  const haystack = note.rawBody.toLowerCase();
  const heading = (note.title + ' ' + note.slug).toLowerCase();
  const reasons = [];
  let score = 0;
  let anchor = '';
  if (files) {
    // URL 编码、字符实体和 Markdown 转义可能改变文件名；此时不能靠原文排除候选。
    if (files.names.length && (/[%&\\]/.test(note.rawBody) || files.names.some(name => note.rawBody.includes(name)))) {
      const { sources } = inspectMarkdown(note, location);
      for (const path of sources) {
        if (!files.paths.has(path)) continue;
        score += 100;
        anchor ||= basename(path).toLowerCase();
        if (reasons.length < 3) reasons.push(`源码路径：${path.slice(0, 140)}`);
        if (reasons.length === 3 && !location.forReminder) break;
      }
    }
    if (!score) {
      const words = new Set(heading.match(/[\p{L}\d_-]+/gu));
      for (const part of note.slug.toLowerCase().split(/[-_]/)) words.add(part);
      for (const hint of files.hints) {
        if (!words.has(hint) && !(/\p{Script=Han}/u.test(hint) && heading.includes(hint))) continue;
        anchor = hint;
        reasons.push(`标题或主题词：${hint.slice(0, 100)}`);
        score = 8;
        break;
      }
    }
  }
  for (const term of terms) {
    const titleHit = heading.includes(term);
    const matched = titleHit || haystack.includes(term) || note.id.toLowerCase().includes(term);
    if (!matched && !files) return null; // search 按空格分词，所有词都须命中。
    if (!matched) continue;
    score += titleHit ? 5 : 1;
    if (reasons.length < 4) reasons.push(`${titleHit ? '标题或主题' : '正文或路径'}：${term.slice(0, 80)}`);
    anchor ||= term;
  }
  if (files && score === 0) return null;
  const start = Math.max(0, haystack.indexOf(anchor) - 65);
  const snippet = note.rawBody.slice(start, start + 220).replace(/\s+/g, ' ').trim();
  const decision = note.decision?.replace(/\s+/g, ' ').trim().slice(0, 160);
  return { ...summary(note), score, reasons, snippet, ...(decision && { decision }) };
}

function reminderPriority(item) {
  if (item.lifecycle === 'rejected') return 3;
  const context = item.title + ' ' + (item.decision ?? '');
  if (/取代|替代|废止|supersed/i.test(context)) return 2;
  return /兼容|契约|协议|compatib|contract/i.test(context) ? 1 : 0;
}

function assess(files, query, items) {
  const suggest = (recommendation, reason, targetId) => ({
    advisory: true, recommendation, reason, ...(targetId ? { targetId } : {})
  });
  const changed = /行为变更|改变行为|架构调整|变更契约|新增功能|修改协议|改变格式|引入依赖/.test(query);
  if (/^(?:纯格式化|仅格式化|只改注释|(?:仅|只)?修正?错别字|纯排版|格式化|typo|format(?:ting)? only)[。.!！\s]*$/i.test(query)) {
    return suggest('skip', '描述为纯机械改动；确认不改变行为后免写，受管路径用 Note-Skip 说明理由。');
  }
  if (/推翻|翻转|取代旧|新决策|改变原决定|改变原有理由|supersede/i.test(query)) {
    return suggest('create', '决定或理由改变，新建并与原决定互链，不覆盖旧理由。');
  }
  const target = items.find(item => item.lifecycle === 'implemented' && item.score >= 100);
  const followUp = files.length && files.every(path => /(?:^|\/)(?:__tests__|tests?|\.github\/workflows)\/|\.(?:test|spec)\./i.test(path));
  if (target && !changed && (followUp || /^(?:补测试|补回归|修 CI|同一决定的后续)$/i.test(query))) {
    return suggest('reference', '若仅补同一决定的测试或 CI 且原事实不变，提交时用 Note-Ref 引用原篇。', target.id);
  }
  if (target) return suggest('update', '已落地笔记引用了变更文件。先核实归属；同一决定只更新事实，理由翻转则新建互链。', target.id);
  if (!files.length && !query) return suggest('skip', '没有提供变更依据；先确认变更范围，不能据此豁免实际改动。');
  return suggest('create', '没有明确归属的已落地笔记。核实候选后，非平凡的新决定另写；机械改动免写。');
}

/** 列表按条、正文按 Unicode 码点分页。错误不返回磁盘路径或堆栈。 */
export function queryNotes(action, options = {}) {
  const { root, repoRoot, id, section = '', query = '', lifecycle, cls, files = [], offset = 0, limit = 10 } = options;
  const fail = error => ({ ok: false, action: typeof action === 'string' ? action.slice(0, 32) : '', error });
  if (!['search', 'read', 'related', 'assess', 'health'].includes(action)) return fail('不支持的笔记查询。');
  if (![root, repoRoot].every(path => typeof path === 'string' && isAbsolute(path))) return fail('需要绝对笔记根与仓库根。');
  if (lifecycle !== undefined && !LIFECYCLES.includes(lifecycle)) return fail('未知生命周期。');
  if (cls !== undefined && !CLASSES.includes(cls)) return fail('未知分类。');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) return fail('分页参数无效。');
  if (typeof query !== 'string' || query.length > 512 || typeof section !== 'string' || section.length > 120) return fail('查询词或节名无效或过长。');
  if (!Array.isArray(files) || files.length > 128 || files.some(file => !sourcePath(file))) return fail('files 只接受仓库内的相对文件路径。');
  if (lifecycle === 'archived' && action !== 'search' && action !== 'read') return fail('归档只供显式检索与读取。');
  if (action === 'related' && !files.length) return page(action, [], options);
  try {
    const unsafeRoot = checkRoot(root, repoRoot);
    if (unsafeRoot) return fail(unsafeRoot);
    const matches = note => (!cls || note.cls === cls) && (!lifecycle || note.lifecycle === lifecycle);
    if (action === 'read') {
      const note = readInlineNote(root, id);
      if (!note || !matches(note)) return fail('未找到可读笔记，请使用检索结果中的完整相对 id。');
      const content = section ? sectionText(inspectMarkdown(note, options).sections, section, note) : note.rawBody;
      if (content === undefined) return fail('未找到指定小节。');
      const result = page(action, Array.from(content), options);
      return { ...result, ...summary(note), section, content: result.content.join('') };
    }
    const notes = buildInlineData(root).filter(note => note.date && matches(note)
      && (lifecycle === 'archived' || note.lifecycle !== 'archived'));
    if (action === 'health') {
      const { issues, counts } = diagnose(notes, options);
      return { ...page(action, issues, options), scanned: notes.length, counts, advisory: true };
    }
    const paths = files.map(sourcePath);
    const hints = action === 'search' ? null : fileHints(paths);
    const terms = [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))];
    if (terms.length > 12) return fail('一次最多检索 12 个关键词。');
    const items = notes.map(note => rank(note, terms, hints, options)).filter(Boolean);
    // 批量提醒中，先在精确命中间按否决等优先级排序，再比覆盖文件数；弱匹配不会挤掉精确命中。
    const remind = action === 'related' && options.forReminder;
    items.sort((a, b) => {
      if (remind && a.score >= 100 && b.score >= 100) {
        const priority = reminderPriority(b) - reminderPriority(a);
        if (priority) return priority;
      }
      return b.score - a.score;
    });
    const result = page(action, items, options);
    return action === 'assess' ? { ...result, ...assess(paths, query.trim(), items) } : result;
  } catch {
    return fail('无法读取或解析笔记，请检查路径、权限与笔记格式。');
  }
}
