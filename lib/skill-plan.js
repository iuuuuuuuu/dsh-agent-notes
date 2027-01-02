/** 两个项目同步入口的唯一目标清单。原文用于辨认旧副本，补丁后的字节才是写入目标。 */
import fs, { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { SKILL_DIR, parseFrontmatter } from './skill.js';
import { patchVendoredScript } from './vendored-patch.js';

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

/** 不能把链接指向的仓库外文件当作可写副本，读取失败也不能误作缺失。 */
export function currentFile(root, path) {
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    const info = stat(current);
    if (!info) return undefined;
    if (current === path ? !info.isFile() || info.nlink > 1 : !info.isDirectory()) {
      throw new Error(`拒绝同步链接或类型不符的路径：${current}`);
    }
  }
  return readFileSync(path);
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

/** 检查到提交之间的修改不在本次授权内；目录可写也不能借替换改写只读文件。 */
function checkedMode(root, file) {
  const current = currentFile(root, file.path);
  if (file.current ? !current?.equals(file.current) : current !== undefined) {
    throw new Error(`文件在检查后发生变化，请重新预览：${file.path}`);
  }
  if (!current) return undefined;
  fs.accessSync(file.path, fs.constants.W_OK);
  return stat(file.path).mode & 0o777;
}

/** 逐层记录确实由本批创建的目录，失败时只撤掉仍为空的目录。 */
function prepareDir(root, dir, created) {
  const missing = [];
  for (let path = dir; path !== root && !stat(path); path = dirname(path)) missing.push(path);
  for (const path of missing.reverse()) {
    fs.mkdirSync(path);
    created.push(path);
  }
}

function restore(root, { file, backup, temp, content }) {
  // 新增目标是临时文件的另一目录项。先移除这条已知链接，再按普通项目文件复查。
  if (!backup) fs.unlinkSync(temp);
  const current = currentFile(root, file.path);
  if (!backup && !current) return;
  if (!current?.equals(content)) throw new Error('写入后内容又发生变化，保留现场');
  if (backup) fs.renameSync(backup, file.path);
  else fs.unlinkSync(file.path);
}

/** 同步和安装工具都先备齐全批，再逐项提交。失败逆序恢复，不承诺跨文件原子可见。 */
export function applyPlan(root, files) {
  const changed = files.filter((file) => !file.same);
  const staged = [];
  const created = [];
  let failure;
  try {
    for (const file of changed) {
      const mode = checkedMode(root, file);
      const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
      const dir = dirname(file.path);
      prepareDir(root, dir, created);
      // 与目标同一文件系统；每个备份可单独保留，不留下无关的中间文件。
      const work = fs.mkdtempSync(join(dir, '.an-skill-sync-'));
      const temp = join(work, 'new');
      const backup = file.current && join(work, `${basename(file.path)}.bak`);
      staged.push({ file, work, temp, backup, mode, content });
      fs.writeFileSync(temp, content, { flag: 'wx' });
      if (backup) {
        fs.writeFileSync(backup, file.current, { flag: 'wx' });
        fs.chmodSync(backup, mode);
        fs.chmodSync(temp, mode);
      }
    }
    for (const entry of staged) {
      const { file, mode, temp, backup } = entry;
      if (checkedMode(root, file) !== mode) throw new Error(`权限发生变化，请重新预览：${file.path}`);
      // rename 会覆盖刚出现的同名文件。新增项用 link 一步发布完整内容或报 EEXIST。
      if (backup) fs.renameSync(temp, file.path);
      else fs.linkSync(temp, file.path);
      entry.applied = true;
    }
  } catch (error) {
    failure = error;
  }

  const problems = [];
  for (const entry of staged.reverse()) {
    if (failure && entry.applied) {
      try { restore(root, entry); } catch (error) {
        const backup = entry.backup ? `；原文件备份：${entry.backup}` : '';
        problems.push(`恢复 ${entry.file.path} 失败：${error.message}${backup}`);
        if (entry.backup) continue;
      }
    }
    try { fs.rmSync(entry.work, { recursive: true, force: true }); }
    catch (error) { problems.push(`清理 ${entry.work} 失败：${error.message}`); }
  }
  if (failure) {
    for (const dir of created.reverse()) {
      try { fs.rmdirSync(dir); }
      catch (error) { problems.push(`清理 ${dir} 失败：${error.message}`); }
    }
  }
  if (problems.length) {
    const status = failure ? `同步失败：${failure.message}` : '同步已写入';
    throw new Error(`${status}；${problems.join('；')}`, { cause: failure });
  }
  if (failure) throw failure;
  return changed;
}
