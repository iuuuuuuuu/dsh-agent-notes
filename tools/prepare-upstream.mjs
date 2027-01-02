#!/usr/bin/env node
/**
 * 仅用于隔离 checkout：sync 暂存待审快照；原门禁通过后，preview 在其上
 * 生成独立的升版增量。二者都不创建提交、标签或远端引用。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bumpVersionFiles } from './bump-version.mjs';
import { parseChangelog, verifyRelease } from './release-check.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const NOTE = '.agents/notes/implemented/process/2027-01-02-reviewed-upstream-sync.md';
const SYNC_PATHS = ['skills/agent-notes', 'tools/upstream-manifest.json', 'upstream.json'];
const DIFF = ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv'];
const read = (name) => readFileSync(join(ROOT, name), 'utf8');
const git = (...args) => execFileSync('git', args, {
  cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024
});

function reviewGuide(base, ref, version) {
  return [
    '# 上游同步候选（不是发布）',
    '',
    `主线基线：\`${base}\`；上游提交：\`${ref}\`。`,
    '在本次运行的 Artifacts 下载 `upstream-sync-candidate`，解压到仓库外，将 CANDIDATE 设为解压目录的绝对路径。',
    '在干净的克隆中逐条执行，失败即停。若 main 已前进，在新基线上重跑工作流，不要直接套用旧补丁。',
    '',
    '```sh',
    ': "${CANDIDATE:?请先指定解压目录}"',
    'git fetch origin main --tags',
    `test "$(git rev-parse origin/main)" = "${base}"`,
    `git switch -c sync/upstream-${ref.slice(0, 12)} ${base}`,
    'git apply --check --index "$CANDIDATE/sync.patch"',
    'git apply --index "$CANDIDATE/sync.patch"',
    'git diff --cached',
    '```',
    '',
    '核对上游代码、增删清单、归属和未发布日志，确认可信后再运行代码。机械同步保留提交说明中的 Note-Ref，若引入新的行为或规则决定，同批补充对应笔记并暂存。',
    '',
    '```sh',
    'npm ci',
    'npx --no-install playwright-core install --with-deps chromium',
    'npm run notes:coverage -- --message-file "$CANDIDATE/COMMIT_EDITMSG"',
    'npm run notes:supersession',
    'git commit -F "$CANDIDATE/COMMIT_EDITMSG"',
    'npm run check',
    '```',
    '',
    '获准后由维护者推送工作分支，向 main 开 PR，等必需检查 verify 通过。若采用压缩合并，最终提交也须包含 Note-Ref。',
    '',
    `**不要将 release-preview.patch 放入同步 PR**。它仅是 sync.patch 之上的 v${version} 预览增量，包含包版本、锁文件和整个未发布段。`,
    '预览只检查包、发版记账和第三方归属，不代表已通过标签一致性检查。正式发版须另获授权，复核版本、日期、内容和标签。',
    ''
  ].join('\n');
}

/** 测试或其他步骤不得在已验的暂存快照之外留下改动。 */
function syncPatch(manifest) {
  git('diff', '--quiet', '--no-ext-diff', '--no-textconv');
  if (git('ls-files', '--others', '--exclude-standard')) throw new Error('存在候选以外的未跟踪文件');
  const tracked = git('ls-files', '-z', '--', 'skills/agent-notes').split('\0').filter(Boolean);
  const expected = new Set(Object.keys(manifest.files).map((name) => `skills/agent-notes/${name}`));
  if (tracked.length !== expected.size || tracked.some((path) => !expected.has(path))) {
    throw new Error('暂存的技能文件与清单不符，请核对新增、删除及被忽略的路径');
  }
  const patch = git(...DIFF, '--cached', 'HEAD', '--');
  if (!patch) throw new Error('同步候选补丁为空');
  return patch;
}

function main([mode, output, ...rest]) {
  if (!['sync', 'preview'].includes(mode) || !output || rest.length) {
    throw new Error('仅在隔离检出中运行：node tools/prepare-upstream.mjs <sync|preview> <工件目录>');
  }
  if (realpathSync(git('rev-parse', '--show-toplevel').trim()) !== realpathSync(ROOT)) {
    throw new Error('检出目录不是当前仓库根');
  }
  const { ref } = JSON.parse(read('upstream.json'));
  const manifest = JSON.parse(read('tools/upstream-manifest.json'));
  if (!/^[a-f0-9]{40}$/.test(ref) || ref !== manifest.ref) {
    throw new Error('上游提交与清单必须指向同一个固定 commit');
  }
  const { errors, version } = verifyRelease();
  if (errors.length) throw new Error(errors.join('；'));
  const log = read('CHANGELOG.md');
  const sections = parseChangelog(log);
  const pending = sections[0]?.version === 'Unreleased';
  if (sections[pending ? 1 : 0]?.version !== version
      || sections.slice(1).some((s) => s.version === 'Unreleased')
      || (pending && sections[0].date !== null)) {
    throw new Error('CHANGELOG.md 顶部必须是可选的未发布段及当前版本段');
  }
  const entry = `- 同步内置决策笔记技能至上游提交 \`${ref}\`。`;
  const base = git('rev-parse', 'HEAD').trim();
  const message = `chore(sync): 同步内置决策笔记技能至 ${ref}\n\n基线：${base}\n\nNote-Ref: ${NOTE}\n`;
  const messagePath = join(output, 'COMMIT_EDITMSG');
  const patchPath = join(output, 'sync.patch');
  const unreleased = /^## \[Unreleased\][ \t]*\r?$/m;

  if (mode === 'sync') {
    git('diff', '--cached', '--quiet');
    git('diff', '--quiet', '--', 'CHANGELOG.md', 'package.json', 'package-lock.json');
    if (!git('status', '--porcelain', '--untracked-files=all', '--', ...SYNC_PATHS)) {
      throw new Error('上游未变化，不生成候选');
    }
    const next = pending
      ? log.replace(unreleased, `## [Unreleased]\n\n${entry}`)
      : log.replace(/^## \[.*$/m, `## [Unreleased]\n\n${entry}\n\n$&`);
    mkdirSync(output);
    writeFileSync(join(ROOT, 'CHANGELOG.md'), next);
    git('add', '-A', '--', ...SYNC_PATHS, 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md');
    writeFileSync(patchPath, syncPatch(manifest));
    writeFileSync(messagePath, message);
    return;
  }

  if (readFileSync(patchPath, 'utf8') !== syncPatch(manifest)
      || readFileSync(messagePath, 'utf8') !== message || !pending || !sections[0].body.includes(entry)) {
    throw new Error('同步快照或提交说明已改变，必须重新生成并验证');
  }
  const { after } = bumpVersionFiles('minor');
  const date = new Date().toISOString().slice(0, 10);
  writeFileSync(join(ROOT, 'CHANGELOG.md'), log.replace(unreleased, `## [${after}] - ${date}`));
  /* 未暂存的三份元数据以暂存的同步候选为基线，不包含第二份技能副本。 */
  const delta = git(...DIFF, '--', 'package.json', 'package-lock.json', 'CHANGELOG.md');
  if (!delta) throw new Error('升版预览补丁为空');
  writeFileSync(join(output, 'release-preview.patch'), delta);
  writeFileSync(join(output, 'REVIEW.md'), reviewGuide(base, ref, after));
}

if (import.meta.filename === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`✖ 无法生成上游候选：${error.message}`);
    process.exitCode = 1;
  }
}
