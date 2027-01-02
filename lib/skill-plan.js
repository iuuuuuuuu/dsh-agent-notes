/** 两个项目同步入口的唯一目标清单。原文用于辨认旧副本，补丁后的字节才是写入目标。 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { currentFile } from './file-batch.js';
import { SKILL_DIR, parseFrontmatter } from './skill.js';
import { patchVendoredScript } from './vendored-patch.js';
export { applyPlan, currentFile } from './file-batch.js';

export const PROJECT_SKILL_REL = join('.agents', 'skills', 'agent-notes');
export const NOTE_SKILL_NAMES = new Set(['agent-notes', 'write-notes-like-deepseek']);
const CORE = ['agent-note-tree.ts', 'verify-agent-note-tree.ts', 'verify-agent-note-format.ts',
  'verify-archived-agent-notes.ts'];
const SCRIPTS = [...CORE, 'archive-agent-note.ts', 'build-board.ts', 'check-note-anchors.ts'];
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

/** 优先完整技能，保留自定义名称的脚本布局；绝不把包自身的 skills/ 当成项目写入目标。 */
export function resolveLayout(root) {
  const skills = join(root, '.agents', 'skills');
  const names = new Set(NOTE_SKILL_NAMES);
  if (stat(skills)?.isDirectory()) {
    for (const entry of readdirSync(skills, { withFileTypes: true })) {
      if (entry.isDirectory()) names.add(entry.name);
    }
  }
  let partial;
  for (const owner of ['.agents', '.claude']) {
    for (const name of owner === '.agents' ? names : NOTE_SKILL_NAMES) {
      const projectDir = join(root, owner, 'skills', name);
      if (!stat(projectDir)?.isDirectory()) continue;
      const scriptsDir = join(projectDir, 'scripts');
      const official = NOTE_SKILL_NAMES.has(name);
      const candidate = { projectDir, scriptsDir, assetsDir: join(projectDir, 'assets'), present: true,
        layout: `${owner === '.agents' ? '' : '.claude/'}skills/${name}`, full: official };
      if (CORE.every((file) => stat(join(scriptsDir, file))?.isFile())) return candidate;
      const marker = join(projectDir, 'SKILL.md');
      if (!official || partial) continue;
      if (stat(marker)?.isFile()) {
        const identity = parseFrontmatter(readFileSync(marker, 'utf8')).data.name;
        if (!identity || NOTE_SKILL_NAMES.has(identity)) partial = candidate;
      } else if (CORE.some((file) => stat(join(scriptsDir, file))?.isFile())) {
        partial = candidate;
      }
    }
  }
  if (partial) return partial;
  const legacy = join(root, '.agents', 'notes-scripts');
  if (stat(legacy)?.isDirectory()) {
    /* build-board.ts 依赖 ../assets/；该布局没有技能正文，也不能把 .agents/notes 算成额外文件。 */
    return { projectDir: dirname(legacy), scriptsDir: legacy, assetsDir: join(root, '.agents', 'assets'),
      layout: 'notes-scripts', full: false, present: SCRIPTS.some((file) => stat(join(legacy, file))?.isFile()) };
  }
  const projectDir = join(root, PROJECT_SKILL_REL);
  return { projectDir, scriptsDir: join(projectDir, 'scripts'), assetsDir: join(projectDir, 'assets'),
    layout: 'skills/agent-notes', full: true, present: false };
}

/** 只枚举声明的配套，而不是把技能目录里的运行状态（如 .synced-version）分发给项目。 */
function sourceFiles(full) {
  const files = [...SCRIPTS.map((name) => `scripts/${name}`), 'assets/agent-notes-board.html'];
  if (full) {
    files.push('SKILL.md');
    for (const dir of ['references', 'templates']) {
      for (const entry of readdirSync(join(SKILL_DIR, dir), { withFileTypes: true })) {
        if (entry.isFile() && !entry.name.startsWith('.')) files.push(`${dir}/${entry.name}`);
      }
    }
  }
  return files.sort();
}

/** --force-vendored 仍只针对脚本，不扩大到技能正文、文档或看板模板。 */
export function buildSkillPlan(root, options = {}) {
  const layout = resolveLayout(root);
  const files = [];
  const skipped = [];
  if (!layout.present && !options.install) return { ...layout, files, skipped };
  for (const rel of sourceFiles(layout.full)) {
    const script = rel.startsWith('scripts/');
    const path = script ? join(layout.scriptsDir, rel.slice('scripts/'.length)) : join(layout.projectDir, rel);
    const original = readFileSync(join(SKILL_DIR, rel));
    const current = currentFile(root, path);
    let content = original;
    let patched = [];
    let isPrevious = false;
    if (script) {
      const result = patchVendoredScript(rel.slice('scripts/'.length), original.toString('utf8'));
      if (result.reason) throw new Error(`未写入：${result.reason}`);
      if (current && result.previous) {
        // 只调整期望值的换行；本地多一个字节或混用换行都仍视作分叉。
        const eol = current.includes('\r\n') ? '\r\n' : '\n';
        const bytes = code => Buffer.from(code.replace(/\r?\n/g, eol));
        isPrevious = current.equals(bytes(result.previous));
        content = bytes(result.code);
      } else content = Buffer.from(result.code);
      patched = result.applied;
    }
    const same = current?.equals(content) === true;
    if (current && !same && !isPrevious && !current.equals(original) && !(script && options.forceVendored === true)) {
      const reason = '本地改过或来源不明，保留' + (script ? '；确认要覆盖请加 --force-vendored' : '，请手动合并');
      skipped.push({ path, reason });
      continue;
    }
    files.push({ path, content, patched, current, same });
  }
  return { ...layout, files, skipped };
}
