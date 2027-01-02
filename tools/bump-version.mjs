#!/usr/bin/env node
/**
 * 同步递增 package.json 与 package-lock.json 的根包版本。
 *
 * 为什么需要：这个仓库要被 dsh 市场 / 官方插件源 / 第三方识别到「有更新」，
 * 而它们看的是**版本号**。内容变了但版本号不动，对它们来说等于没更新。
 *
 * 用法：
 *   node tools/bump-version.mjs patch     # 0.2.0 -> 0.2.1（修 bug）
 *   node tools/bump-version.mjs minor     # 0.2.0 -> 0.3.0（新功能）
 *   node tools/bump-version.mjs major     # 0.2.0 -> 1.0.0（破坏性变更）
 *   node tools/bump-version.mjs           # 默认 patch
 *
 * 只改包与锁文件的版本；日志归调用方维护，不动 git、不打 tag。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const KINDS = new Set(['major', 'minor', 'patch']);

/**
 * 按语义化版本递增。
 *
 * @param {string} version 当前版本，如 `0.2.0`。
 * @param {'major'|'minor'|'patch'} kind 递增哪一段。
 * @returns {string} 新版本。
 */
export function bump(version, kind) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (match === null) throw new Error(`版本号格式不合法: ${version}`);
  if (!KINDS.has(kind)) throw new Error(`未知的递增类型: ${kind}（可选 major / minor / patch）`);
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (kind === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (kind === 'minor') {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

/** 先核对三处根版本，再一起递增；不能误改同版本的传递依赖。 */
export function bumpVersionFiles(kind) {
  const pkgPath = join(PACKAGE_ROOT, 'package.json');
  const lockPath = join(PACKAGE_ROOT, 'package-lock.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const before = pkg.version;
  const after = bump(before, kind);
  const root = lock.packages?.[''];
  if (lock.version !== before || root?.version !== before) {
    throw new Error('package-lock.json 的顶层与根包版本必须先与 package.json 一致，未升版。');
  }
  pkg.version = lock.version = root.version = after;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  return { before, after };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const kind = (process.argv[2] ?? 'patch').toLowerCase();
  try {
    const { before, after } = bumpVersionFiles(kind);
    console.log(`${before} -> ${after}（${kind}）`);
  } catch (error) {
    console.error(`✖ 升版失败：${error.message}`);
    process.exitCode = 1;
  }
}
