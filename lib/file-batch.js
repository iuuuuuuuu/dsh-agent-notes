/** 项目配套和上游副本共用的写入计划。只依赖 Node，不加载技能或运行任何上游代码。 */
import fs, { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });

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

/** 先备齐全批，再逐项提交。失败逆序恢复，不承诺跨文件原子可见。 */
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
