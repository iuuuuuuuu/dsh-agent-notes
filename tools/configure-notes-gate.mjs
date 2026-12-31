#!/usr/bin/env node
/**
 * 把一个仓库的「笔记门禁配套」升级到本插件当前这一版。
 *
 * ## 为什么需要这个工具
 *
 * 真实项目的现状是：每个仓库各自拷了一份 vendored 脚本（`.agents/skills/<技能名>/scripts/`
 * 或 `.agents/notes-scripts/`），拷过去之后就再没人同步。实测 5 个在用仓库里有 4 份
 * **仍然是未修复版**的格式门禁，会把行内代码里的 `<!--` 当成 HTML 注释、
 * 把合法笔记判红（那正是 sourin-flutter-spike 踩过并自己打补丁的缺陷）。
 *
 * 手工拷文件解决不了这个问题：下次还是得手工。所以做成一条命令：
 *
 *   node tools/configure-notes-gate.mjs --root <目标仓库> [--dry-run] [--check]
 *
 * ## 它改什么、不改什么
 *
 * - **改**：`scripts/` 下的 vendored 脚本（含执行期补丁后的内容）、`assets/` 下的看板模板、
 *   以及（新建时）`SKILL.md` / `references/` / `templates/`。
 * - **不改**：目标仓库自己的 `.agents/notes/`（那是他的内容）、自己的门禁壳
 *   （`notes-gate.mjs`）、自己的额外脚本（`notes-coverage.mjs` 等）。
 * - **沿用布局**：已有完整技能优先，其次是项目技能正文或 `.agents/notes-scripts/`；
 *   全新安装才创建 `.agents/skills/agent-notes/`。
 *
 * ## 退出码
 *
 * 0 = 已是最新（或已写入）；1 = `--check` 下发现有差异；2 = 无法进行（参数/IO 问题）。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyPlan, buildSkillPlan, currentFile } from '../lib/skill-plan.js';
export { resolveLayout } from '../lib/skill-plan.js';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析命令行。
 *
 * @param {string[]} argv 参数。
 * @returns {{ root?: string, dryRun: boolean, check: boolean, help: boolean }} 解析结果。
 */
export function parseArgs(argv) {
  /* 两种「强制」分开：vendored 脚本与仓库级工具被本地改过的概率完全不同 ——
     实测 6 个在用仓库里有 2 个 fork 过 vendored 的归档脚本（route-deck、wt-port），
     而那两个工具**没有**任何一个仓库动过。用一个 --force 会把两种风险捆在一起：
     只想更新工具时，顺手把人家修好的 vendored 脚本覆盖掉（本轮真的发生过一次）。 */
  const out = {
    root: undefined, dryRun: false, check: false,
    force: false, forceVendored: false, forceTools: false,
    withTools: false, help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim() === '') throw new Error('--root 需要一个路径');
      out.root = value.trim();
      i += 1;
    } else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--check') out.check = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--force-vendored') out.forceVendored = true;
    else if (arg === '--force-tools') out.forceTools = true;
    else if (arg === '--with-tools') out.withTools = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return out;
}

/**
 * 算出一份「应当写入」的文件清单与内容（先算后写，便于 `--check` / `--dry-run`）。
 *
 * @param {string} root 目标仓库根。
 * @returns {{ files: Array<{ path: string, content: Buffer | string, patched: string[] }>, layout: string }} 计划。
 */
export function buildPlan(root, options = {}) {
  const { files, skipped, layout } = buildSkillPlan(root, { install: true, forceVendored: options.forceVendored });

  /* 仓库级门禁工具：notes-coverage / notes-supersession。
     它们是**插件侧的流程判据**（要看 git 区间、要认 Note-Skip / Note-Ref），
     由目标仓库自己的 CI 调用，所以必须随配套一起升级 ——
     否则会出现「插件里加了新出口，目标仓库那份还不认」的漂移
     （实测：6 个仓库的副本都停在 Note-Ref 之前的版本，73 行差异）。 */
  if (options.withTools === true) {
    for (const name of ['notes-coverage.mjs', 'notes-supersession.mjs']) {
      const from = join(PACKAGE_ROOT, 'tools', name);
      if (!existsSync(from)) continue;
      const targetPath = join(root, 'tools', name);
      const content = readFileSync(from);
      const current = currentFile(root, targetPath);
      const same = current?.equals(content) === true;
      if (current && !same && options.forceTools !== true) {
        skipped.push({ path: targetPath, reason: '与当前版本不同（可能是旧副本，也可能本地改过）；确认后加 --force-tools' });
        continue;
      }
      files.push({ path: targetPath, content, patched: [], current, same });
    }
  }

  return { files, skipped, layout };
}

/**
 * 比较计划与磁盘现状。
 *
 * @param {Array<{ path: string, content: Buffer | string }>} files 计划。
 * @returns {{ changed: string[], same: string[] }} 需要写的与已一致的（绝对路径）。
 */
export function diffPlan(files) {
  const changed = [];
  const same = [];
  for (const file of files) {
    const current = existsSync(file.path) ? readFileSync(file.path) : undefined;
    const want = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8');
    if (current === undefined || !current.equals(want)) changed.push(file.path);
    else same.push(file.path);
  }
  return { changed, same };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`✖ ${error.message}\n`);
    process.exit(2);
  }
  if (args.help || args.root === undefined) {
    process.stdout.write([
      '用法: node tools/configure-notes-gate.mjs --root <目标仓库> [--dry-run] [--check]',
      '',
      '  --dry-run  只打印将要写入/新建的文件，不落盘',
      '  --check    有差异即退出 1（适合放进 CI 防止配套落后）',
      '  --force-vendored  覆盖「本地改过」的 vendored 脚本（默认跳过 —— 有仓库 fork 过它们）',
      '  --force-tools     覆盖「与当前版本不同」的仓库级工具（默认跳过）',
      '  --force           上面两者都强制（会用一行告警提醒你它很宽）',
      '  --with-tools 同时同步仓库级门禁工具（tools/notes-coverage.mjs、notes-supersession.mjs）',
      '',
      '布局沿用已有技能（含旧名与 .claude）或 .agents/notes-scripts/；全新安装使用 .agents/skills/agent-notes/。',
      '不触碰目标仓库的 .agents/notes/ 与其自己的门禁壳/额外脚本。'
    ].join('\n') + '\n');
    process.exit(args.help ? 0 : 2);
  }

  const root = resolve(args.root);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`✖ 目标仓库不存在或不是目录: ${root}\n`);
    process.exit(2);
  }

  if (args.force === true) {
    process.stderr.write('[configure-notes-gate] 警告：--force 会同时覆盖 vendored 脚本与仓库级工具；'
      + '只想更新其中一类时请用 --force-vendored / --force-tools。\n');
  }
  const { files, skipped, layout } = buildPlan(root, {
    forceVendored: args.forceVendored === true || args.force === true,
    forceTools: args.forceTools === true || args.force === true,
    withTools: args.withTools === true
  });
  const { changed, same } = diffPlan(files);

  process.stdout.write(`布局: ${layout}\n`);
  process.stdout.write(
    `配套文件: ${files.length} 个（一致 ${same.length}，需更新 ${changed.length}，跳过 ${skipped.length}）\n`
  );
  /* 被跳过的必须逐条打印 —— 它们**没有**被检查、也不会被更新。
     实测教训：我把 route-deck 里一份本地 fork 误覆盖后又还原，之后跑 --dry-run
     只看到「一致 9，需更新 0」，完全看不出那份 fork 已被跳过、更看不出它存在。
     而 --check 在这种情况下还会说「已是最新」—— 那是假绿。 */
  for (const item of skipped) {
    process.stdout.write(`  跳过 ${item.path}\n        原因：${item.reason}\n`);
  }

  if (args.check) {
    for (const path of changed) process.stdout.write(`  需更新 ${path}\n`);
    if (skipped.length > 0) {
      /* 已存在且被跳过 ⇒ 这一份**与当前版本不同**，只是工具不去动它。
         不把它算成失败（fork 可能是刻意的），但必须让调用方看见 ——
         否则 --check 的「已是最新」就是假绿。 */
      process.stdout.write(`  注意：${skipped.length} 个文件与当前版本不同，但按规则未被检查/更新（见上）。\n`);
    }
    process.exit(changed.length > 0 ? 1 : 0);
  }

  if (args.dryRun) {
    for (const path of changed) process.stdout.write(`  将写入 ${path}\n`);
    process.exit(0);
  }

  const written = applyPlan(root, files);
  const patched = written.filter((file) => file.patched.length > 0).map((file) => `${file.path}（${file.patched.join('、')}）`);
  for (const line of patched) process.stdout.write(`  已打补丁 ${line}\n`);
  process.stdout.write(`已写入 ${written.length} 个文件。\n`);
  process.exit(0);
}

/* 临时目录或安装路径含链接时，argv[1] 和模块路径的字面值不同，不能静默跳过 main。 */
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`✖ 配置配套失败：${error.message}\n`);
    process.exitCode = 2;
  }
}
