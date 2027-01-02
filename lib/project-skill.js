/** 项目副本只在显式同步时写入；检测、预览和应用共用打过补丁的目标清单。 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hasAgentNotes } from './board.js';
import { findRepoRoot } from './notes.js';
import { parseFrontmatter } from './skill.js';
import { applyPlan, buildSkillPlan, NOTE_SKILL_NAMES } from './skill-plan.js';

export { SKILL_DIR as BUNDLED_SKILL_DIR } from './skill.js';
export { PROJECT_SKILL_REL } from './skill-plan.js';
export const REQUIRED_MARKER = 'SKILL.md';

/** 只枚举项目识别的候选位置，不查盘：删除或移动后，旧位置也要触发重判。 */
export function projectSkillPaths(cwd, root) {
  const skillPaths = [join(root, 'skills', 'agent-notes', REQUIRED_MARKER)];
  for (const dir of new Set([cwd, root])) {
    for (const owner of ['.agents', '.claude']) {
      for (const name of NOTE_SKILL_NAMES) {
        skillPaths.push(join(dir, owner, 'skills', name, REQUIRED_MARKER));
      }
    }
  }
  return skillPaths;
}

/**
 * 项目是否有可展示的决策笔记，或已经安装这套技能。
 *
 * 已有笔记与技能安装是两个独立入口：旧项目可能只保留 notes-scripts，
 * 没有项目技能目录。只认技能会让这种真实项目的看板消失。
 * 空 notes 目录、翻译旁挂和无关的 notes 技能则不能证明已接入。
 *
 * @param {string | undefined} projectCwd 会话目录。
 * @param {(cwd: string) => string[]} [resolveRoots] 与看板共用的根解析器（含配置覆盖和同源工作树）。
 * @param {{ strict?: boolean }} [options] 看板须区别扫描失败与空树；会话自动策略默认跳过读错。
 * @returns {boolean} 是否应显示笔记看板。
 */
export function projectUsesNotes(projectCwd, resolveRoots, options) {
  if (typeof projectCwd !== 'string' || !isAbsolute(projectCwd.trim())) return false;
  const cwd = resolve(projectCwd.trim());
  try {
    if (!statSync(cwd).isDirectory()) return false;
  } catch {
    return false;
  }

  const root = findRepoRoot(cwd);
  for (const path of projectSkillPaths(cwd, root)) {
    const source = readIfExists(path);
    if (source !== undefined && NOTE_SKILL_NAMES.has(parseFrontmatter(source).data.name)) return true;
  }

  const roots = resolveRoots?.(cwd) ?? [join(cwd, '.agents', 'notes'), join(root, '.agents', 'notes')];
  return [...new Set(roots)].some(root => hasAgentNotes(root, options));
}

/**
 * 递归列出目录下所有文件的相对路径。
 *
 * @param {string} dir 根目录。
 * @param {string} [base] 递归基准（内部用）。
 * @returns {string[]} 相对路径列表（用 `/` 分隔，便于跨平台比较）。
 */
function listFiles(dir, base = dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      /* 统一成 `/`：Windows 的 `\` 会让相对路径比较失败。 */
      out.push(relative(base, full).split(sep).join('/'));
    }
  }
  return out.sort();
}

/**
 * 读文件内容；读不到返回 undefined。
 *
 * @param {string} file 绝对路径。
 * @returns {string | undefined} 内容。
 */
function readIfExists(file) {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** 只有配置脚本可以创建全新副本。命令没有有效的项目目录时绝不回落到宿主 cwd。 */
function projectPlan(projectCwd) {
  const cwd = typeof projectCwd === 'string' ? projectCwd.trim() : '';
  const result = { present: false, behind: false, projectDir: '', layout: '',
    changed: [], missing: [], extra: [], protected: [] };
  if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return { result, files: [] };
  }
  const root = findRepoRoot(cwd);
  const { projectDir, layout, present, files, skipped, scriptsDir, assetsDir, full } = buildSkillPlan(root);
  Object.assign(result, { projectDir, layout, present });
  if (!present) return { result, files };

  const rel = (file) => relative(projectDir, file.path).split(sep).join('/');
  const managed = new Set([...files, ...skipped].map(rel));
  const dirs = full ? [projectDir] : [scriptsDir, assetsDir];
  result.extra = dirs.flatMap((dir) => listFiles(dir, projectDir))
    .filter((name) => !managed.has(name) && name !== '.synced-version').sort();
  result.protected = skipped.map(rel).sort();
  result.changed = [...result.protected];
  for (const file of files) {
    if (file.same) continue;
    if (file.current === undefined) result.missing.push(rel(file));
    else result.changed.push(rel(file));
  }
  result.changed.sort();
  result.missing.sort();
  result.behind = result.changed.length > 0 || result.missing.length > 0;
  return { result, root, files, rel };
}

export function inspectProjectSkillCopy(projectCwd) {
  return projectPlan(projectCwd).result;
}

/** 分叉不是缺少升级；只剩分叉时，不要求用户反复确认无法完成的更新。 */
export function buildDriftHint(info, commands = true) {
  if (!info?.present || !info.behind) return undefined;
  const total = info.changed.length + info.missing.length;
  const kept = info.protected?.length ?? 0;
  const summary = `项目副本有 ${total} 个文件与配套版本不一致（改 ${info.changed.length}、缺 ${info.missing.length}）。`;
  const protection = kept ? `其中 ${kept} 个可能是本地修改，同步会保留，请手动核对。` : '';
  if (!commands || total === kept) return summary + protection;
  return summary + protection + '请先问用户是否更新，再用 `/agent-notes sync-skill` 预览，确认后加 `--yes` 落盘。';
}

/** written 只含安全差异；skipped 是已一致项，kept 是额外文件，protected 是分叉。 */
export function syncProjectSkillCopy(projectCwd, options = {}) {
  const { result, root, files, rel } = projectPlan(projectCwd);
  const { projectDir, present, layout } = result;
  const written = [];
  const skipped = [];
  if (present) {
    for (const file of files) (file.same ? skipped : written).push(rel(file));
    if (options.dryRun !== true) applyPlan(root, files);
  }
  return { present, layout, projectDir, written, skipped, kept: result.extra, protected: result.protected };
}
