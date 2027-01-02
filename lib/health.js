/** 健康检查只提供证据，不替代门禁；不读取源码内容、不修改笔记。 */
import { lstatSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { createNoteCache, inlineEvidence, noteTargetIds } from './board.js';
import { sectionText } from './note-markdown.js';
import { sourcePath } from './source-path.js';

export { sectionText };

const features = createNoteCache();
export const markdownCacheStats = features.stats;

/** 沿用看板已核实的原文；相同文件在不同仓库根下的源码相对路径可能不同。 */
export function inspectMarkdown(note, { root, repoRoot }) {
  const path = resolve(root, note.id);
  const repo = resolve(repoRoot);
  const base = resolve(root);
  let value = features.get(path, item => item.raw === note.rawBody && item.repo === repo && item.base === base);
  if (!value) {
    const data = resolveEvidence(note, { root: base, repoRoot: repo });
    value = { raw: note.rawBody, repo, base, ...data };
    let cost = 4 * note.rawBody.length + 2 * (repo.length + base.length) + 128 * data.sections.size;
    for (const source of data.sources) cost += 128 + 2 * source.length;
    for (const relation of data.relations) cost += 96 + 2 * relation.id.length;
    features.set(path, value, cost);
  }
  return {
    sections: new Map(value.sections), sources: new Set(value.sources), explicit: new Set(value.explicit),
    relations: value.relations.map(item => ({ ...item }))
  };
}

/** Markdown 目标已按原文提取，只有源码相对路径随仓库根变化。 */
function resolveEvidence(note, { root, repoRoot }) {
  const { sections, citations, relations } = inlineEvidence(note);
  const sources = new Set();
  const explicit = new Set();
  const folder = dirname(join(root, note.id));
  for (const { value, link } of citations) {
    const path = sourcePath(link ? relative(repoRoot, resolve(folder, value)) : value);
    if (!path || /[<>*?|]/.test(path)) continue;
    // 允许路径名中的空格；首个目录前的空白通常来自 node src/a.js 一类命令。
    if (!link && (/^@|^[^/]*\s/.test(path) || path.startsWith('.probe/'))) continue;
    sources.add(path);
    if (link || path.includes('/')) explicit.add(path);
  }
  return { sections, sources, explicit, relations };
}

function sourceExists(repoRoot, path) {
  let current = repoRoot;
  let stat;
  // 不探测符号链接目的地，也不把无法验证的目标断言为丢失。
  for (const part of path.split('/')) {
    current = join(current, part);
    try { stat = lstatSync(current, { throwIfNoEntry: false }); }
    catch (error) { return error.code === 'ENOTDIR' ? false : undefined; }
    if (!stat) return false;
    if (stat.isSymbolicLink()) return undefined;
  }
  return stat.isFile();
}

function blank(text = '') {
  const cleaned = text.replace(/<!--[^]*?-->/g, '').trim();
  return !cleaned || /^(?:todo|tbd|待填写?|待补充|[.。…_-]+|<[^<>\n]+>)[。.!！]?$/i.test(cleaned);
}

export function diagnose(notes, location) {
  const issues = [];
  const counts = {};
  const ids = noteTargetIds(notes);
  const titles = new Map();
  const decisions = new Map();
  const checked = new Map();
  const today = Date.now();
  for (const note of notes) {
    const { id, title, lifecycle, date } = note;
    const add = (kind, detail, relatedId) => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      issues.push({ kind, id, detail: detail.slice(0, 240), ...(relatedId ? { relatedId } : {}) });
    };
    const { sections, explicit, relations } = inspectMarkdown(note, location);
    const problem = sectionText(sections, 'problem');
    const decision = sectionText(sections, 'decision', note);
    const key = title.toLowerCase().replace(/\s+/g, '');
    const body = decision?.replace(/\s+/g, '');
    if (blank(title) || blank(problem) || blank(decision)) {
      add('empty-template', '标题、问题或决定/提案为空或仍含模板占位，请检查正文。');
    } else {
      const twin = titles.get(key) ?? decisions.get(body);
      if (twin) add('duplicate', titles.has(key) ? '标题相同，请核对是否重复。' : '决定正文相同，请核对是否重复。', twin);
      if (!titles.has(key)) titles.set(key, id);
      if (body.length >= 20 && !decisions.has(body)) decisions.set(body, id);
    }
    const days = Math.floor((today - Date.parse(date)) / 86400000);
    if (lifecycle === 'proposed' && days >= 90) add('stale-proposal', `提出已 ${days} 天，请确认是否继续。`);
    for (const path of explicit) {
      if (!checked.has(path)) checked.set(path, sourceExists(location.repoRoot, path));
      if (checked.get(path) === false) add('missing-source', `未找到引用文件：${path}`);
    }
    for (const { kind, id: other } of relations) {
      if (other === id || !ids.has(other)) continue;
      add(kind, kind === 'conflict' ? '链接旁提及冲突，核对两篇适用范围。' : '链接旁提及替代，核对是否仍然有效。', other);
    }
  }
  return { issues, counts };
}
