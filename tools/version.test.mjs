/**
 * 版本号与版本探针的测试。
 *
 * 背景：这个仓库要被 dsh 市场 / 官方插件源 / 第三方识别到「有更新」，
 * 它们看的是**版本号**。内容变了但版本号不动，对它们来说等于没更新。
 * 同时版本号又是自更新的快速探针 —— 只查一个 package.json 就够判断，
 * 不必每次拉 21 个技能文件（实测 2028ms -> 79ms）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bump } from './bump-version.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('version: bump 三种递增都符合语义化版本', () => {
  assert.equal(bump('0.2.0', 'patch'), '0.2.1');
  assert.equal(bump('0.2.0', 'minor'), '0.3.0');
  assert.equal(bump('0.2.0', 'major'), '1.0.0');
  /* 进位必须把低位清零，否则市场会看到 1.9.9 -> 1.10.9 这种诡异版本。 */
  assert.equal(bump('0.2.9', 'minor'), '0.3.0', 'minor 必须把 patch 归零');
  assert.equal(bump('1.9.9', 'patch'), '1.9.10', 'patch 不得动高位');
  assert.equal(bump('1.9.9', 'major'), '2.0.0', 'major 必须把 minor/patch 归零');
});

test('version: 非法版本号必须抛错，不许猜', () => {
  /* 猜一个默认值会让版本号静默跑偏，宁可让 CI 变红。 */
  assert.throws(() => bump('abc', 'patch'), /格式不合法/);
  assert.throws(() => bump('1.2', 'patch'), /格式不合法/);
  assert.throws(() => bump('', 'patch'), /格式不合法/);
  assert.throws(() => bump('1.2.3-beta', 'minor'), /格式不合法/);
  assert.throws(() => bump('01.2.3', 'minor'), /格式不合法/);
  assert.throws(() => bump('1.2.3', 'typo'), /递增类型/);
});

test('version: 升版命令仅改三处根版本，输入不一致则拒绝写入', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'an-bump-')));
  t.after(() => {
    assert.equal(dirname(realpathSync(dir)), realpathSync(tmpdir()));
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, 'tools'));
  const cli = 'tools/bump-version.mjs';
  copyFileSync(join(ROOT, cli), join(dir, cli));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', windowsHide: true });
  const pkg = { name: 'demo', version: '1.2.9' };
  const indirect = { version: pkg.version, license: 'MIT' };
  const lock = {
    name: pkg.name, version: pkg.version, lockfileVersion: 3,
    packages: { '': { ...pkg }, 'node_modules/sub': indirect }
  };
  const pkgPath = join(dir, 'package.json');
  const lockPath = join(dir, 'package-lock.json');
  writeFileSync(pkgPath, JSON.stringify(pkg));
  assert.equal(run('minor').status, 1, '没有锁文件必须拒绝');
  assert.equal(readFileSync(pkgPath, 'utf8'), JSON.stringify(pkg));
  for (const invalid of [
    { ...lock, version: '1.2.8' },
    { ...lock, packages: { '': { version: '1.2.8' } } },
    { ...lock, packages: {} }
  ]) {
    writeFileSync(lockPath, JSON.stringify(invalid));
    const result = run('minor');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /package-lock\.json/);
    assert.equal(readFileSync(pkgPath, 'utf8'), JSON.stringify(pkg));
    assert.equal(readFileSync(lockPath, 'utf8'), JSON.stringify(invalid));
  }

  writeFileSync(lockPath, JSON.stringify(lock));
  for (const [args, version] of [[[], '1.2.10'], [['minor'], '1.3.0'], [['major'], '2.0.0']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(pkgPath, 'utf8')), { ...pkg, version });
    assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')), {
      ...lock, version, packages: { ...lock.packages, '': { ...pkg, version } }
    });
  }
});

test('version: package.json 的版本号是合法的语义化版本', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/, `版本号不合法: ${pkg.version}`);
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version, '锁文件顶层版本必须与包版本一致');
  assert.equal(lock.packages[''].version, pkg.version, '锁文件根包版本必须与包版本一致');
});

test('version: 自更新用版本号做探针，且本地记录文件不进版本库', () => {
  /* 探针机制的两个关键点，改动时不能丢：
     1. self-update 读的是 package.json 的 version（不是 API 的 commit SHA，
        那条路实测 jsDelivr 返回 null、GitHub API 被限流）；
     2. 记录文件必须在 .gitignore 里，否则每次同步都会把本地状态提交进去。 */
  const source = readFileSync(join(ROOT, 'lib', 'self-update.js'), 'utf8');
  assert.match(source, /package\.json/, '探针必须读 package.json');
  assert.match(source, /resolveRemoteVersion/, '必须有版本解析函数');
  assert.match(source, /SYNCED_VERSION_FILE/, '必须记录已同步版本');

  const ignore = readFileSync(join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /\.synced-version/, '.synced-version 必须被 gitignore');
});

test('version: package.json 版本与最新 git tag 必须一致', async () => {
  /* 市场与插件读的是 package.json 的 version，用户看的是 git tag。
     两者不一致时，「发布了 v0.2.0」与「插件自称 0.1.0」会同时成立，
     市场和第三方就无法确定该拿哪一版。
     没有 tag（新仓库）时跳过 —— 那是正常状态，不是缺陷。 */
  const { spawnSync } = await import('node:child_process');
  const tags = spawnSync('git', ['tag', '--list', 'v*', '--sort=-v:refname'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true
  });
  /* git 不可用（比如从 tarball 安装）时跳过，不误报。 */
  if (tags.status !== 0) return;
  const list = String(tags.stdout).trim().split(/\r?\n/).filter((line) => line !== '');
  if (list.length === 0) return;

  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(
    `v${pkg.version}`,
    list[0],
    `package.json 版本 (${pkg.version}) 必须与最新 tag (${list[0]}) 一致`
  );
});
