#!/usr/bin/env node
/**
 * 覆盖门禁：**该写笔记的改动，必须同批带一篇笔记**。
 *
 * ## 为什么需要它（这是本仓库真实踩过的坑）
 *
 * 既有的 `notes:gate` 校验的是「**已经写了的**笔记格式对不对」——
 * 头块、状态、必备节、备选方案、相对链接。它**从不检查「该写而没写」**。
 * 于是出现了一个稳定复现的失效模式：
 *
 *   修 CI 时连续 5 次提交改了 `.github/workflows/verify.yml`，一次笔记都没写。
 *   而这恰恰是规范里明确要求记录的「改了流程与工具链」。
 *
 * 原因不是规范写错了 —— 规范连「对 AI 来说写在散文里的规矩等于没有规矩」
 * 都写进去了。真正的原因是：**判断「要不要写」这一步全靠模型自觉，
 * 而多轮对话里它一定会忘。** 规范自己承认这一点，却没有给出兜底。
 *
 * 所以这里把「要不要写」从语义判断降级成**机械可判定的路径规则**：
 * 改动命中受管路径，同一次提交要带笔记，或用自己的 Note-Ref / Note-Skip 说明。
 *
 * ## 判定口径
 *
 * 从暂存索引或每个被检提交推断含源码的顶层目录与仓库根源码文件，另查流程文件、
 * 清单和显式受管文件。豁免笔记树、文档/依赖目录和机械产物，详见下方路径规则。
 *
 * ## 为什么做成「路径白名单」而不是「判断这次改动是否非平凡」
 *
 * 后者需要理解 diff 语义。路径规则能在每个快照重现判定：不明目录给出告警，
 * 机械改动可明确说明，不让门禁猜测动机。
 *
 * ## 用法
 *
 *   node <脚本路径>                      # 检查暂存区（提交钩子用）
 *   node <脚本路径> --range A..B         # 检查提交区间（CI 用）
 *   node <脚本路径> --since <base-ref>   # 只检查「本 PR 自己带来的提交」：
 *                                        #   先 git merge-base <base-ref> HEAD
 *                                        #   求分叉点，再查 <分叉点>..HEAD
 *   node <脚本路径> --config <file>      # 显式指定配置，优先于当前索引或各自提交的
 *                                        #   .agents/notes-coverage.json
 *
 * ## `--range` 与 `--since` 的区别（别用错，那是两种不同的问题）
 *
 * `--range A..B` 按 Git 的字面区间检查。`--since <base-ref>` 先求与 HEAD 的
 * 分叉点，再查 `<分叉点>..HEAD`。只有一个分叉点时，直接给 `<base-ref>..HEAD`
 * 也会得到相同的提交集合；若传入的区间起点更早，就可能包含接入门禁前的旧提交。
 * 两者都按各自提交的清单、规则和说明判定，不能替另一个提交顶账。
 *
 * 分叉点求不出来时**判失败并说明原因**（退出码 2）：不是 git 仓库、
 * base-ref 不存在、浅克隆缺对象、空仓库（HEAD 尚未诞生）——
 * 一律不静默退化成全历史或全绿。
 *
 * 环境变量：
 *   NOTES_COVERAGE_BASE   与 --range 等价（CI 里传 base sha 更方便）
 *
 * 退出码：0=通过（该写的都写了，或本来就不需要写）；1=有改动缺笔记；2=无法判定。
 * **2 也必须算失败** —— 「查不到」绝不能当成「没问题」。
 */
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve, win32 } from 'node:path';

/**
 * 默认的「受管路径」判定：**靠仓库自身的结构自动推断，不写死任何路径**。
 *
 * 为什么必须自动推断：这道门禁要装进各种各样的仓库 —— Node、Flutter+Rust、
 * 纯脚本仓、多语言 monorepo。把 `lib/`、`tools/` 写死只对某一个仓库成立，
 * 换到 `src/`、`app/`、`crates/`、`packages/` 就静默失效，而那正是
 * 「看起来有门禁、其实没在管」的最坏形态。
 *
 * 推断依据是**仓库里存在的文件**，不是猜测：
 *
 * 1. **源码目录**：顶层目录下若存在常见源码后缀的文件，视为源码目录
 *    （`lib/`、`src/`、`app/`、`crates/`、`packages/` 等都会被认出来）。
 * 2. **配置文件**：仓库根的清单/配置（`tsconfig.json`、`pubspec.yaml`、
 *    `Cargo.toml`、`go.mod`…）改动属于工具链变更。
 * 3. **流程文件**：`AGENTS.md` / `CLAUDE.md` / `.github/workflows/` 定义规则本身。
 * 4. **文档目录**：`docs/` 下的**计划与工作日志**不算决策笔记的替代品，
 *    所以默认**不**要求笔记（见 EXEMPT_PREFIXES），否则每天的计划更新
 *    都会被逼着立一篇，噪音立刻淹掉真信号。
 *
 * `sourceDirs` 显式替换自动推断，`noteDirs` 替换默认笔记根；`managedFiles` 和
 * `exemptFiles` 额外指定单个文件。
 */

/**
 * 常见源码文件后缀。用来判断某个顶层目录里到底有没有代码。
 *
 * 刻意包含非 JS 生态：这道门禁要在 Flutter/Dart、Rust、Go、Kotlin 仓库里工作。
 */
const SOURCE_EXTENSIONS = Object.freeze([
  '.dart', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.rs', '.go', '.kt', '.java', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.cs', '.rb', '.php', '.py', '.scala', '.ex', '.exs', '.lua', '.sh'
]);

/**
 * 仓库根上的清单/配置文件：改了它们等于改工具链或依赖约束。
 *
 * **但不包含 `package.json`**：那是版本号与依赖清单，日常发布只改版本号，
 * 属于规范明令「严禁立笔记」的机械改动。把它无条件受管会让每次发版
 * 都被逼着写一篇注水笔记 —— 实测确认这是通用化第一版引入的回归。
 *
 * 判断依据是「这个文件一改，行为/架构/契约会变吗」：
 *   `pubspec.yaml` 的依赖约束、`Cargo.toml` 的 feature 会影响构建结果 → 受管
 *   `package.json` 的 `version` 字段 → 不受管
 * 若某个仓库确实希望 `package.json` 也受管，在 `.agents/notes-coverage.json`
 * 里用 `exemptFiles` 反过来控制并不方便，所以更好的做法是允许
 * `managedFiles` 配置（见 loadConfig）。
 */
const MANIFEST_FILES = Object.freeze([
  'pnpm-workspace.yaml', 'tsconfig.json',
  'pubspec.yaml',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml', 'requirements.txt', 'setup.py',
  'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'Podfile', 'Gemfile', 'composer.json', 'CMakeLists.txt'
]);

/**
 * 流程文件：定义「什么算改动」的规则本身。改它必须解释。
 *
 * `.agents/notes-scripts/` 在这里：那是门禁脚本本身，改它等于改规则。
 * 若漏了它，就会出现「改进门禁不用写笔记」的后门 —— 实测踩过
 * （第一版把整个 `.agents/` 豁免，门禁脚本自己的改动也不需要笔记）。
 */
const PROCESS_FILES = Object.freeze([
  'AGENTS.md',
  'CLAUDE.md',
  '.github/workflows/',
  '.agents/notes-scripts/',
  '.githooks/'
]);

/**
 * 判断一个路径是否命中「目录型」清单项。
 *
 * 清单项统一写成带尾斜杠的形式，这里同时容忍写成不带斜杠的历史写法 ——
 * 实测踩过：`.githooks` 写成不带斜杠时，`endsWith('/')` 判断直接跳过它，
 * 于是那个目录静默不受管。
 *
 * @param {string} path 仓库相对路径。
 * @param {readonly string[]} entries 清单项。
 * @returns {boolean} 是否命中。
 */
function hitDirEntry(path, entries) {
  return entries.some((entry) => path.startsWith(entry.endsWith('/') ? entry : `${entry}/`));
}

/**
 * 明确**不要求**笔记的路径前缀。
 *
 * `docs/` 是主要一条：本类仓库习惯把计划、工作日志、排查记录写在
 * `docs/notes/` 下，那是**过程**不是**决策**。若把 docs 也纳入受管，
 * 每天的计划更新都会被逼着立一篇决策笔记，几天之内整个笔记树就被注水，
 * 人开始用 `--no-verify`，门禁等于废掉。
 *
 * 这条判断有实测依据：在某个 Flutter 仓库统计最近 30 次提交，
 * 只有 2 次带笔记，但其中大部分是 `docs(round-66): ...` 改计划文件 ——
 * 那些本来就不该立决策笔记。真正漏的是改了 `lib/` 却没记的那几次。
 *
 * **注意 `.agents/` 不在这里。** 第一版把整个 `.agents/` 豁免，结果
 * 门禁脚本自己（`.agents/notes-scripts/notes-coverage.mjs`）改动也不要求
 * 笔记 —— 那是给「改门禁不写笔记」留后门，正是本门禁要堵的洞。
 * 现在只精确豁免**笔记目录本身**（见 noteDirs），`.agents/` 下其它内容
 * 照常按源码/工具链判定。
 */
const EXEMPT_PREFIXES = Object.freeze([
  'docs/',
  '.probe/',
  'node_modules/',
  'vendor/',
  'third_party/'
]);

/**
 * 受管路径内的豁免项（精确匹配）—— 各仓库可通过配置追加。
 *
 * 只豁免**机械产物**：例如某个同步工具写出来的哈希清单，
 * 为它写笔记是纯噪音。
 *
 * 注意这里**只放生成物，不放源码** —— 我第一版把 `tools/sync-upstream.mjs`
 * 误放进来，等于给「改门禁不写笔记」留了后门，正是本门禁要堵的那个洞。
 */
const DEFAULT_EXEMPT_FILES = Object.freeze([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'pubspec.lock'
]);

/**
 * 允许「这次确实不需要笔记」的显式标记。
 *
 * 提交信息里单独一行 `Note-Skip: <理由>` 即可放行。要求理由非空，
 * 因为「写了理由」这个动作本身就会让人再想一遍 —— 空理由直接拒绝。
 *
 * 为什么保留这个口子：路径白名单必然有误报（比如改个错别字、
 * 或纯粹调整注释）。没有合法出口的门禁只会被非法出口（--no-verify）绕过，
 * 那样连检查都跑不起来了。
 */
// `.` 不跨行，`\S` 要求本行确有内容。空模板行不能把下一行的正文或 Note-Ref 当成理由。
const SKIP_MARKER = /^Note-Skip:(.*\S.*)$/m;

/**
 * 「这个提交属于**已经记录过的那篇决策**」的标记。
 *
 * ## 为什么需要它（2026-10-25，Owner 指出「为了写笔记而写笔记」）
 *
 * 覆盖门禁要求**每个提交各自**带笔记（一个提交的笔记不能替另一个顶账）。
 * 那条严格性本身是对的 —— 它防的是「一个提交带笔记、后面跟着三个不相干的改动」。
 * 但代价是：**同一个决定拆成三次提交，就得写三篇笔记**。
 * 实测那两个仓库里，功能/修复常被拆成「实现 → 补测试 → 修 CI」三次推，
 * 于是要么写三篇近乎重复的笔记（注水），要么每次都写 `Note-Skip`（丢信息）。
 *
 * `Note-Ref:` 给第三条路：**声明这次提交属于已有那篇**。
 * 与 `Note-Skip` 的区别是它指向具体一段论证，而且**要能被核对**
 * （路径必须存在于本次快照、属于配置的笔记根）—— 不是一句"我觉得不用写"。
 */
const NOTE_REF_MARKER = /^Note-Ref:(.*\S.*)$/m;

/** 和独立的 supersession 门禁一样，按 Git 路径规范化仓库内的相对目录或文件。 */
function repoPath(value) {
  if (!value.trim() || value.includes('\0') || win32.isAbsolute(value)) return undefined;
  const rel = posix.normalize(value.replaceAll('\\', '/'));
  return rel === '..' || rel.startsWith('../') ? undefined : rel;
}

const DEFAULT_NOTE_DIR = '.agents/notes';

function inNoteTree(path, noteDirs) {
  // 若明确把仓库根设为笔记根，仍须检查源码，不能豁免整个项目。
  return noteDirs.some(dir => dir === '.' ? path.endsWith('.md') : path.startsWith(`${dir}/`));
}

/** 目录豁免和决策凭据是两件事。同批改动与 Note-Ref 都只认快照里的普通 Markdown。 */
function isDecisionNote(path, rules) {
  if (!rules.markdown.has(path) || !inNoteTree(path, rules.noteDirs)) return false;
  // 默认根与关联门禁排除相同的说明和译文；自定义根可以直接放扁平的 ADR。
  if (!rules.noteDirs.includes(DEFAULT_NOTE_DIR) || !path.startsWith(`${DEFAULT_NOTE_DIR}/`)) return true;
  const rel = path.slice(DEFAULT_NOTE_DIR.length + 1);
  if (!rel.includes('/') || rel.endsWith('.zh.md') || rel === 'archived/AGENTS.md') return false;
  return !/^(?:implemented|proposed|rejected)\/(?:AGENTS|CLAUDE)\.md$/.test(rel);
}

/** Note-Ref 不读工作区：未暂存的文件或后续提交才加入的文件不是既有笔记。 */
function resolveNoteRef(value, rules) {
  const rel = repoPath(value.trim());
  if (rel && isDecisionNote(rel, rules)) return { ok: true, path: rel };
  if (!rel || !inNoteTree(rel, rules.noteDirs)) {
    return { ok: false, reason: `Note-Ref 必须指向笔记目录 ${rules.noteDirs.join('、')} 下的笔记（收到 ${value.trim()}）` };
  }
  if (!rel.endsWith('.md')) return { ok: false, reason: `Note-Ref 必须指向 .md 笔记（收到 ${rel}）` };
  if (!rules.markdown.has(rel)) {
    return { ok: false, reason: `Note-Ref 指向的笔记不存在或不是本次快照的普通文件（${rel}）` };
  }
  return { ok: false, reason: `目录说明或翻译旁挂不是独立决策笔记（${rel}）` };
}

/**
 * git 输出的上限。
 *
 * `spawnSync` 默认 1MB，大仓库 `git ls-files` 会超。取值与
 * deepseek-harness 的 change-scope.ts 一致。
 */
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;

/**
 * 跑 git 并返回 stdout。
 *
 * cwd 取**当前工作目录**而不是脚本所在目录：门禁要能对任意仓库生效
 * （测试就是在临时仓库里跑它），写死 PACKAGE_ROOT 会让它永远只看本仓库，
 * 换到别的项目就静默失效 —— 那是假绿的另一种形态。
 *
 * `maxBuffer` 显式放大到 64MB：`spawnSync` 默认 1MB，仓库大时 `git ls-files`
 * 会 ENOBUFS。实测：超限时 `status` 为 `null`，所以不会假绿（会走失败分支），
 * 但会**误报「无法判定」**，让门禁在大仓库上不可用。
 * 这个值取自 deepseek-harness 的 change-scope.ts。
 *
 * @param {string[]} args git 参数。
 * @param {{ bytes?: boolean }} [options] 配置使用原始字节，先核对 UTF-8 再解析。
 * @returns {{ ok: boolean, out: string|Buffer, err: string, statusCode: number|null }} 结果。
 */
function git(args, { bytes = false } = {}) {
  const result = spawnSync('git', args, {
    cwd: process.cwd(),
    encoding: bytes ? 'buffer' : 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_OUTPUT
  });
  return {
    ok: result.status === 0,
    out: result.stdout ?? '',
    err: String(result.stderr ?? ''),
    /* git 失败时 status 才是有意义的诊断（例如浅克隆缺对象是 128）；
       被信号杀掉时为 null，调用方拼成 `exit=null` 照样能看出来不是正常退出。 */
    statusCode: result.status ?? null
  };
}

/**
 * 暂存区比较索引；区间只比较 Git 树。无父提交时 `git diff <sha>^!` 实际会与工作区比较，
 * 所以使用 `diff-tree --root` 对比空树。`--cc` 保留合并口径：只查相对所有父提交都改了的路径。
 *
 * ## 为什么带这一串 flag（全部来自 deepseek-harness 的 change-scope.ts）
 *
 * 我最初判定它们「不必要」，理由是「我没能构造出受影响的场景」。
 * 那是**错误的判据** —— 防御性 flag 的价值恰恰在于防那些罕见的、
 * 有人特意配置过的场景。逐条实测后全部推翻：
 *
 * - `-z`：**实测真缺陷**。不带它时 git 会把非 ASCII 路径转义成
 *   `"lib/\344\270\255..."` 并加引号，`startsWith('lib/')` 直接失败 ⇒
 *   中文路径的源码改动**静默放行**。这条是实际会踩到的。
 * - `--no-ext-diff` / `--no-textconv`：防 `.gitattributes` 里配了外部
 *   diff 驱动或 textconv，把文件内容换掉影响判定。
 * - `--no-renames`：改名检测受 `diff.renameLimit` 影响，仓库大时行为不确定。
 *   钉住之后「改名」稳定表现为「删旧 + 增新」，判定可复现。
 * - `--ignore-submodules=none`：防本地 `submodule.<name>.ignore = all`
 *   让 submodule 变更从列表里消失。
 * - 结尾的 `--`：防参数被当成路径。
 *
 * @param {string} [revision] 指定时为被检提交，否则检查暂存区。
 * @returns {{ ok: boolean, files: string[] | undefined, err: string }} 路径列表。
 */
function diffPaths(revision) {
  const command = revision ? ['diff-tree', '--root', '-r', '--cc', '--no-commit-id'] : ['diff', '--cached'];
  const result = git([
    '-C', repoRoot, ...command,
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--ignore-submodules=none',
    '--name-status',
    '-z',
    '--diff-filter=ACMR', // 删除旧笔记不算同批带了笔记。
    ...(revision ? [revision] : []),
    '--'
  ]);
  if (!result.ok) return { ok: false, files: undefined, err: result.err };
  return { ok: true, files: statusLinesZ(result.out), err: '' };
}

/**
 * 取本次要检查的变更文件列表。
 *
 * 三种模式返回的形状不同，因为它们的正确语义本就不同：
 *   - 暂存区（本地钩子）：一次提交一批，合并看是**对的**；
 *   - 区间（CI）：可能含多次提交，必须**逐个提交**看。
 *     合并看会漏：区间里只要有一次带了笔记，其余改代码的提交全被掩护过去。
 *     实测确认：`base..HEAD` 含「带笔记的 probe1」+「改 lib 无笔记的 probe2」
 *     被判通过 —— 而那正是「一次 push 多个提交」的常见形态。
 *   - `--since <base-ref>`：区间的一种**来源**，先求 merge-base 分叉点，
 *     再按上面的区间规则逐个提交判定。
 *
 * @param {string[]} argv 命令行参数。
 * @returns {{ mode: 'staged'|'range', label: string, files?: string[],
 *             commits?: {sha: string, subject: string, body: string}[],
 *             reason?: string }} 检查目标。
 */
function collectTargets(argv) {
  const rangeFlag = argv.indexOf('--range');
  const rangeValue = rangeFlag >= 0 ? argv[rangeFlag + 1] : undefined;
  const sinceFlag = argv.indexOf('--since');
  const envBase = process.env.NOTES_COVERAGE_BASE;

  if (sinceFlag >= 0) {
    const baseRef = argv[sinceFlag + 1];
    /* `--since` 后面没给出可用的引用（漏了值、给了空串，
       或者把 `--since=origin/main` 写成了 `--since --range` 这种两段式错位），
       一律判失败 —— **不能**当成「没给 --since」而退回暂存区模式：
       那样这次 CI 什么都没查却报告通过，正是这道门禁唯一要防的失效。 */
    if (typeof baseRef !== 'string' || baseRef === '' || baseRef.startsWith('-')) {
      return {
        mode: 'range',
        label: '--since',
        headline: '✖ --since 后面缺少基准引用，本次检查无效。',
        reason: `用法：--since <base-ref>（如 origin/main 或一个 base sha）；收到的下一个参数是 ${JSON.stringify(baseRef ?? null)}。`
      };
    }
    /* 两个区间来源同时给 ⇒ 不知道该信哪个。判失败而不是挑一个 ——
       「挑一个」的最坏结果是查了另一个区间还报告通过（假绿）。 */
    if (rangeFlag >= 0 || (typeof envBase === 'string' && envBase !== '')) {
      return {
        mode: 'range',
        label: `--since ${baseRef}（与 --range/NOTES_COVERAGE_BASE 冲突）`,
        headline: '✖ 区间来源冲突，本次检查无效。',
        reason: '一次只允许一个区间来源：删掉 --range（或清空 NOTES_COVERAGE_BASE），或删掉 --since。'
      };
    }
    const forked = resolveMergeBase(baseRef);
    if (!forked.ok) {
      return {
        mode: 'range',
        label: `--since ${baseRef}`,
        headline: '✖ 求不出 merge-base 分叉点，本次检查无效。',
        reason: forked.reason
      };
    }
    return collectRangeCommits(
      `${forked.sha}..HEAD`,
      `--since ${baseRef}（分叉点 ${forked.sha.slice(0, 7)}）`
    );
  }

  const range = rangeValue ?? envBase;
  if (typeof range === 'string' && range !== '') {
    /* 允许 `--range <sha>`：自动补成 <sha>..HEAD。 */
    const spec = range.includes('..') ? range : `${range}..HEAD`;
    return collectRangeCommits(spec, spec);
  }

  /* 本地：默认看暂存区（commit-msg 钩子的语义）。 */
  const result = diffPaths();
  if (!result.ok) {
    return { mode: 'staged', label: '暂存区', reason: `git diff --cached 失败: ${result.err.trim()}` };
  }
  return { mode: 'staged', label: '暂存区', files: result.files };
}

/**
 * 求 `git merge-base <base-ref> HEAD`，即「本次改动从哪里分出去的」。
 *
 * ## 为什么求不出来必须判失败（退出码 2），而不是退化成全历史或全绿
 *
 * 分叉点求不出来的几种情况，在 CI 里都是**真实**的：
 *   - base-ref 拼错 / 那个分支已被删（force-push、改名）；
 *   - 浅克隆（`fetch-depth: 1`）缺对象 —— CI 配浅克隆很常见；
 *   - 空仓库，HEAD 尚未诞生；
 *   - 根本不是 git 仓库（跑错目录 / 源码没 checkout）。
 *
 * 任何一种如果被当成「没有可查的提交」而放行，就是这道门禁**假绿**：
 * 它看起来在管，实际什么都没查，而这正是它唯一要防的那种失效
 * （漏记笔记的提交照过）。所以这里一律把原因报出来并退出 2。
 *
 * 多分叉点（criss-cross 合并历史）时 git 会输出多行；取第一行，
 * 与 `git merge-base A B` 的默认行为一致 —— 取哪一行都是「一个共同祖先」，
 * 区别只在区间略宽一点，方向是**宁可多查**，不会漏。
 *
 * @param {string} baseRef 基准引用（分支名 / sha / tag）。
 * @returns {{ ok: true, sha: string } | { ok: false, reason: string }} 分叉点或失败原因。
 */
function resolveMergeBase(baseRef) {
  const result = git(['merge-base', baseRef, 'HEAD']);
  if (!result.ok) {
    return { ok: false, reason: `git merge-base ${baseRef} HEAD 失败：${result.err.trim() || `exit=${result.statusCode}`}` };
  }
  const sha = result.out.trim().split('\n')[0]?.trim() ?? '';
  if (sha === '') {
    return { ok: false, reason: `git merge-base ${baseRef} HEAD 没有输出分叉点（base-ref 与 HEAD 无共同祖先，或仓库没有提交）。` };
  }
  return { ok: true, sha };
}

/**
 * 按字面区间 `A..B` 收集提交，供区间模式逐个判定。
 *
 * @param {string} spec Git 区间（字面，不做 merge-base 推导）。
 * @param {string} label 报告里显示的检查范围说明。
 * @returns {{ mode: 'range', label: string, commits?: {sha: string, subject: string, body: string}[], reason?: string }} 检查目标。
 */
function collectRangeCommits(spec, label) {
  // 提交说明允许换行。按 NUL 一次分隔出各自的哈希、主题、正文，不逐条启动 git log。
  const listed = git([
    'log', '--reverse', '--no-show-signature', '--no-notes', '-z', '--format=%H%x00%s%x00%B', spec, '--'
  ]);
  if (!listed.ok) return { mode: 'range', label, reason: `git log 失败: ${listed.err.trim()}` };
  const fields = listed.out.split('\0');
  if (fields.pop() !== '' || fields.length % 3 !== 0) {
    return { mode: 'range', label, reason: 'git log 提交说明不完整' };
  }
  const commits = [];
  for (let i = 0; i < fields.length; i += 3) {
    commits.push({ sha: fields[i], subject: fields[i + 1], body: fields[i + 2] });
  }
  return { mode: 'range', label, commits };
}

/**
 * 解析 `git diff --name-status -z` 的 NUL 分隔输出，只返回文件路径。
 *
 * ## 为什么必须用 -z
 *
 * 不带 `-z` 时 git 会对「不寻常」的路径做 C 风格转义并加引号：
 *
 * ```text
 * A  "lib/\344\270\255\346\226\207.js"     ← 中文路径被转义
 * ```
 *
 * 于是 `startsWith('lib/')` 失败 ⇒ **中文路径的源码改动被静默放行**。
 * 这是实测发现的真缺陷（不是理论风险）：一个叫 `lib/中文.js` 的文件
 * 改了代码，门禁报「改动未命中受管路径」并通过。
 *
 * `-z` 用 NUL 分隔记录，路径原样输出，不做任何转义。
 * 记录格式为：`状态\0路径\0`（改名是 `R100\0旧路径\0新路径\0`）。
 *
 * @param {string} text NUL 分隔的原始输出。
 * @returns {string[]} 路径列表。
 */
function statusLinesZ(text) {
  const records = text.split('\u0000').filter((entry) => entry !== '');
  const out = [];
  let index = 0;
  while (index < records.length) {
    const status = records[index];
    index += 1;
    if (status.startsWith('R') || status.startsWith('C')) {
      /* 改名/复制有两条路径：旧路径跳过，取新路径（它才是当前存在的）。 */
      index += 1;
      if (index < records.length) {
        out.push(records[index]);
        index += 1;
      }
      continue;
    }
    if (index < records.length) {
      out.push(records[index]);
      index += 1;
    }
  }
  return out;
}

/**
 * 判断某个路径是否要求配笔记。
 *
 * 判定顺序（先否后肯，避免豁免表被前面的规则绕过）：
 *   1. 笔记目录自身（写笔记不需要再写笔记）→ 不要求
 *   2. 显式豁免的精确文件（生成物、锁文件）→ 不要求
 *   3. 豁免前缀（`docs/`、依赖目录等）→ 不要求
 *   4. 显式受管、流程文件或根清单 → 要求
 *   5. 检测出的根目录源码或源码目录下的文件 → 要求
 *   6. 其余 → 不要求
 *
 * @param {string} path 仓库相对路径。
 * @param {ReturnType<typeof rulesFor>} rules 生效规则。
 * @returns {boolean} 是否受管。
 */
function isManaged(path, rules) {
  /* 笔记目录自身永远不要求笔记 —— 否则「补一篇笔记」这件事本身又需要一篇笔记。 */
  if (inNoteTree(path, rules.noteDirs)) return false;
  if (rules.exemptFiles.includes(path)) return false;
  if (EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (rules.managedFiles.includes(path)) return true;
  if (PROCESS_FILES.includes(path)) return true;
  if (hitDirEntry(path, PROCESS_FILES)) return true;
  if (MANIFEST_FILES.includes(path)) return true;
  /* 根目录的源码文件（单文件项目常见）：index.js、main.py… */
  if ((rules.rootSourceFiles ?? []).includes(path)) return true;
  return rules.sourceDirs.some((dir) => path.startsWith(`${dir}/`));
}

/**
 * 仓库**根目录**下、直接被 git 跟踪的源码文件。
 *
 * 单文件项目（`index.js` + `package.json`、`main.py`、`app.rb`）很常见，
 * 而它们不属于任何「顶层目录」，`detectSourceDirs()` 看不见。
 * 实测确认过这个洞：只改根目录的 `index.js`，门禁报
 * 「改动未命中受管路径」并放行 —— 那是一个**完全静默的漏检**。
 *
 * 这里把它们单独收出来，按「文件」而非「目录」受管。
 *
 * @param {string[]} trackedFiles 仓库里被 git 跟踪的文件（相对路径）。
 * @returns {string[]} 根目录源码文件名（去重、排序）。
 */
function detectRootSourceFiles(trackedFiles) {
  const hit = new Set();
  for (const path of trackedFiles) {
    /* 只收根目录的：路径里没有 `/`。 */
    if (path.includes('/')) continue;
    const dot = path.lastIndexOf('.');
    if (dot < 0) continue;
    if (SOURCE_EXTENSIONS.includes(path.slice(dot).toLowerCase())) hit.add(path);
  }
  return [...hit].sort();
}

/**
 * 推断仓库里哪些顶层目录是「源码目录」。
 *
 * 判据是**目录里真有代码**，而不是目录名像不像。对索引或提交清单按顶层目录分组，
 * 看是否存在常见源码后缀的文件。
 *
 * 为什么不用「目录名在白名单里」这种简单判断：那要求门禁知道每个仓库的
 * 目录习惯（Flutter 用 `lib/`、Rust 用 `crates/`、monorepo 用 `packages/`），
 * 等于把仓库知识写死进工具。用「有没有代码」判定是语言无关的。
 *
 * @param {string[]} trackedFiles 仓库里被 git 跟踪的文件（相对路径）。
 * @returns {string[]} 源码目录名列表（不含尾斜杠）。
 */
function detectSourceDirs(trackedFiles) {
  const hit = new Set();
  for (const path of trackedFiles) {
    const slash = path.indexOf('/');
    if (slash <= 0) continue;
    const top = path.slice(0, slash);
    if (hit.has(top)) continue;
    /* 只认「顶层目录」本身，不再往下递归：子目录里的代码归属顶层。 */
    const dot = path.lastIndexOf('.');
    if (dot < 0) continue;
    const ext = path.slice(dot).toLowerCase();
    if (SOURCE_EXTENSIONS.includes(ext)) hit.add(top);
  }
  return [...hit].sort();
}

const CONFIG_PATH = '.agents/notes-coverage.json';
const configCache = new Map();

/** 显式文件和快照中的配置使用同一判据；只在配置确实缺失时采用默认规则。 */
function loadConfig(bytes, file) {
  if (!isUtf8(bytes)) throw new Error(`配置 ${file} 不是合法的 UTF-8`);
  let raw;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`配置 ${file} 不是合法的 JSON`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`配置 ${file} 必须是一个 JSON 对象`);
  }
  for (const key of ['sourceDirs', 'exemptFiles', 'managedFiles', 'noteDirs']) {
    const values = raw[key];
    if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== 'string'))) {
      throw new Error(`配置 ${file} 中的 ${key} 必须是字符串数组`);
    }
  }
  if (raw.noteDirs !== undefined) {
    if (!raw.noteDirs.length) throw new Error(`配置 ${file} 中的 noteDirs 不能为空数组`);
    raw.noteDirs = raw.noteDirs.map(dir => {
      const root = repoPath(dir);
      if (!root) throw new Error(`配置 ${file} 中的 noteDirs 必须指定非空的仓库相对目录`);
      return root.replace(/\/$/, '');
    });
  }
  return raw;
}

/** 同一段历史常共用一个配置对象；只按 blob 标识复用配置，不复用另一棵树的路径。 */
function snapshotConfig(oid) {
  if (!oid) return {};
  if (!configCache.has(oid)) {
    const blob = git(['cat-file', 'blob', oid], { bytes: true });
    if (!blob.ok) throw new Error(`读取配置 ${CONFIG_PATH} 失败：${blob.err.trim()}`);
    configCache.set(oid, loadConfig(blob.out, CONFIG_PATH));
  }
  return configCache.get(oid);
}

function invalidSnapshot(scope, error) {
  console.error(`✖ 无法读取${scope}的文件清单或配置，本次检查无效：${error.message}`);
  console.error('  不以默认值继续。退出码 2。');
  process.exit(2);
}

/**
 * 清单、目录归属和笔记存在性必须来自同一快照。暂存查索引，区间逐个查提交树；
 * 只枚举 Git 条目，不检出、遍历工作区或逐文件读内容。两种清单都以 NUL 分隔。
 */
function rulesFor(revision) {
  try {
    const args = revision ? ['ls-tree', '-rz', '--full-tree', revision] : ['ls-files', '--stage', '-z', '--full-name'];
    const listed = git(['-C', repoRoot, ...args]);
    if (!listed.ok) throw new Error(`git ${args[0]} 失败：${listed.err.trim()}`);

    const tracked = [];
    const markdown = new Set();
    let configOid;
    for (const record of listed.out.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) throw new Error(`git ${args[0]} 返回了无效条目`);
      const path = record.slice(tab + 1);
      tracked.push(path);
      const configEntry = path === CONFIG_PATH || path.startsWith(`${CONFIG_PATH}/`);
      if (!configEntry && !path.endsWith('.md')) continue;

      // ls-tree: mode type oid；ls-files --stage: mode oid stage。冲突条目不是已交付文件。
      const [mode, second, third] = record.slice(0, tab).split(' ');
      const regular = /^100(?:644|755)$/.test(mode) && (revision ? second === 'blob' : third === '0');
      if (configEntry && !explicitConfig) {
        if (path !== CONFIG_PATH || !regular) throw new Error(`配置 ${CONFIG_PATH} 必须是已合并的普通文件`);
        configOid = revision ? third : second;
      }
      if (regular && path.endsWith('.md')) markdown.add(path);
    }

    const config = explicitConfig ?? snapshotConfig(configOid);
    return {
      sourceDirs: config.sourceDirs ?? detectSourceDirs(tracked),
      rootSourceFiles: config.sourceDirs === undefined ? detectRootSourceFiles(tracked) : [],
      exemptFiles: [...DEFAULT_EXEMPT_FILES, ...(config.exemptFiles ?? [])],
      managedFiles: config.managedFiles ?? [],
      noteDirs: config.noteDirs ?? [DEFAULT_NOTE_DIR],
      markdown
    };
  } catch (error) {
    invalidSnapshot(revision ? `提交 ${revision.slice(0, 7)}` : '暂存区', error);
  }
}

/**
 * 找出「顶层目录」里的未归类项。
 *
 * 仅有文档的目录可能随项目演进成为源码目录。未归类时只警告；之后每个快照
 * 仍重新检测，不把今天的源码目录用于判定昨天的文档。
 *
 * @param {string[]} paths 本次改动的仓库相对路径。
 * @param {ReturnType<typeof rulesFor>} rules 生效规则。
 * @returns {string[]} 未归类的顶层目录名（去重、已排序）。
 */
function unclassifiedTopDirs(paths, rules) {
  const out = new Set();
  for (const path of paths) {
    const slash = path.indexOf('/');
    /* 只看目录下的文件；顶层散文件由 PROCESS_FILES / MANIFEST_FILES 管。 */
    if (slash <= 0) continue;
    const top = path.slice(0, slash);
    if (rules.sourceDirs.includes(top)) continue;
    /* 已经由流程文件/配置显式受管的目录，不算「未归类」。
       注意清单项可能是**嵌套**的（`.github/workflows/`、`.agents/notes-scripts/`），
       而这里的 `top` 只是顶层段（`.github`、`.agents`）。只做前缀匹配会漏 ——
       实测踩过两次：先 `.agents/notes`，再 `.github/workflows`，
       都出现「明明受管却被报未归类」的噪音误报。
       所以两段都比：整条命中或顶层段命中都算已归类。 */
    if (PROCESS_FILES.some((entry) => {
      const norm = entry.endsWith('/') ? entry : `${entry}/`;
      return norm === `${top}/` || norm.startsWith(`${top}/`);
    })) continue;
    if (rules.managedFiles.some((entry) => entry === `${top}/` || entry.startsWith(`${top}/`))) continue;
    if (EXEMPT_PREFIXES.some((prefix) => prefix === `${top}/`)) continue;
    /* 笔记目录可能是嵌套的（默认 `.agents/notes`），要比**顶层段**而非全路径：
       第一版直接比整条路径，于是 `.agents/notes` 匹配不上 `.agents`，
       写笔记这件事自己被报成「未归类目录」。 */
    if (rules.noteDirs.some((dir) => dir.replace(/\/$/, '').split('/')[0] === top)) continue;
    out.add(top);
  }
  return [...out].sort();
}

/**
 * 从提交信息里找放行标记。
 *
 * @param {string} message 本次提交信息。
 * @returns {string | undefined} 理由；没有标记则为 undefined。
 */
function skipReason(message) {
  /* 只接受两个来源：环境变量，或 commit-msg 传进来的**本次**提交信息。
     绝不回退去读 `git log -1`（上一次提交）—— 实测确认那是永久后门：
     上一条提交写过 `Note-Skip:`，紧接着毫不相干的改动就被静默放行。
     那比没有门禁更危险，因为看起来还在管。 */
  const fromEnv = process.env.NOTES_COVERAGE_SKIP;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  return SKIP_MARKER.exec(message)?.[1];
}

/**
 * 读本次正在创建的提交信息。
 *
 * 由 `commit-msg` 钩子把 `$1`（COMMIT_EDITMSG 路径）通过参数传进来。
 * `pre-commit` 阶段没有这个东西 —— 那时本次提交信息还没生成，
 * 所以 `Note-Skip` 天然要由 `commit-msg` 承担（只用一个钩子会漏）。
 *
 * @returns {string | undefined} 提交信息正文；不是从 commit-msg 调用则为 undefined。
 */
function pendingCommitMessage() {
  const flag = process.argv.indexOf('--message-file');
  const file = flag >= 0 ? process.argv[flag + 1] : undefined;
  if (typeof file !== 'string' || file === '') return undefined;
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/* 仓库根：git 说了算，不靠脚本自己在哪。这样同一份脚本能装进任何仓库。 */
const repoRootResult = git(['rev-parse', '--show-toplevel']);
const repoRoot = repoRootResult.ok ? repoRootResult.out.replace(/\r?\n$/, '') : process.cwd();
const argvAll = process.argv.slice(2);
const target = collectTargets(argvAll);

if (target.mode === 'staged' && target.files === undefined) {
  console.error('✖ 无法判定本次改动是否配了笔记。');
  console.error(`  ${target.reason ?? '未知原因'}`);
  console.error('  这不是「已合规」—— 本次检查无效，退出码 2。');
  process.exit(2);
}
if (target.mode === 'range' && target.commits === undefined) {
  console.error(target.headline ?? '✖ 无法读取提交区间，本次检查无效。');
  console.error(`  检查范围：${target.label}`);
  console.error(`  ${target.reason ?? '未知原因'}`);
  console.error('  这不是「已合规」—— 退出码 2。');
  console.error('  （--since 的分叉点求不出来时不要退化成全历史或全绿：');
  console.error('    那正是「什么都没查却报告通过」的假绿，见文件头说明。）');
  process.exit(2);
}

/* 显式 --config 是调用方指定的外部规则，按仓库根解析一次；默认配置只从被检快照取。 */
const configFlag = argvAll.indexOf('--config');
let explicitConfig;
if (configFlag >= 0) {
  try {
    const value = argvAll[configFlag + 1];
    if (!value || value.startsWith('--')) throw new Error('--config 后面缺少配置文件路径');
    const file = resolve(repoRoot, value);
    explicitConfig = loadConfig(readFileSync(file), file);
  } catch (error) {
    invalidSnapshot('显式 --config', error);
  }
}

function evaluate(files, rules) {
  const managed = files.filter(path => isManaged(path, rules));
  const hasNote = files.some(path => isDecisionNote(path, rules));
  return { managed, ok: managed.length === 0 || hasNote, stray: unclassifiedTopDirs(files, rules) };
}

/** 未归类的顶层目录只警告；区间按各自提交的归属判定，再去重报告。 */
function warnUnclassified(stray) {
  if (stray.length === 0) return;
  console.error(`⚠ 以下顶层目录在所查快照中没被识别为受管：${stray.join('、')}`);
  console.error('  若有遗漏，在仓库根 .agents/notes-coverage.json 的 sourceDirs 中列全源码目录。');
  console.error('  注意：显式 sourceDirs 会替换自动检测结果。');
}

/**
 * 打印「为什么不行 / 怎么修」。被两个失败分支共用。
 *
 * @param {string} scope 检查范围说明。
 * @param {string[]} managed 受管文件。
 * @param {string[]} noteDirs 本次可用的笔记根。
 */
function explainFailure(scope, managed, noteDirs) {
  console.error('✖ 有受管路径的改动，但本次没有带决策笔记。');
  console.error('');
  console.error(`  检查范围：${scope}`);
  for (const path of managed) console.error(`    ${path}`);
  console.error('');
  console.error('**先判断这次该不该写** —— 门禁只认「改没改受管路径」，认不出改动性质；');
  console.error('写一篇凑数的笔记比不写更糟：它会把笔记树注水，后来人分不清哪篇是真决策。');
  console.error('');
  console.error('  属于「机械改动」→ 用下面的 Note-Skip，不要补笔记。典型：');
  console.error('    · 纯格式化 / 错别字 / 无歧义重命名 / 版本打标');
  console.error('    · 同步 vendored 门禁脚本（决策在上游或本插件仓库记过，这里重复记就是噪声）');
  console.error('    · 改注释、改文档措辞（不改行为）');
  console.error('');
  console.error('  确属非平凡（改了行为/契约/流程/落盘格式）→ 在下列任一笔记目录补一篇');
  console.error('（推荐用 agent-notes 技能，含 Problem / Decision / Alternatives considered /');
  console.error('Consequences 四节）：');
  console.error('');
  for (const dir of noteDirs) console.error(`  ${dir}/{proposed|implemented|rejected|archived}/`);
  console.error('    {feature|bug-fix|simplification|architecture|process|testing}/yyyy-mm-dd-主题.md');
  console.error('  同一决定的后续提交可用 Note-Ref: <既有笔记的仓库相对路径>。');
  console.error('');
  console.error('跳过就在提交信息里加一行（理由是必填的，写理由这个动作本身就是要你再想一遍）：');
  console.error('');
  console.error('  Note-Skip: <一句话理由>');
}

/* ── 区间模式：**逐个提交**检查 ───────────────────────────────────────
   实测确认的后门：合并看区间时，只要区间里有**一次**带了笔记，
   其余改代码却漏记的提交全被掩护过去。那正是「一次 push 多个提交」的
   常见形态 —— 也是最需要门禁盯住的形态。所以这里按提交逐个判定。 */
if (target.mode === 'range') {
  const failures = [];
  const strayDirs = new Set();

  for (const commit of target.commits) {
    const got = diffPaths(commit.sha);
    if (!got.ok) {
      console.error('✖ 无法读取提交内容，本次检查无效。');
      console.error(`  git diff-tree ${commit.sha} 失败：${got.err.trim()}`);
      process.exit(2);
    }
    const rules = rulesFor(commit.sha);
    const verdict = evaluate(got.files, rules);
    for (const dir of verdict.stray) strayDirs.add(dir);
    if (verdict.ok) continue;

    /* 每个提交可以用自己的 Note-Skip 放行 —— 但只影响它自己。 */
    const ownSkip = SKIP_MARKER.exec(commit.body)?.[1];
    if (typeof ownSkip === 'string' && ownSkip.trim() !== '') {
      console.log(`  ✔ ${commit.sha.slice(0, 7)} 已用 Note-Skip 放行 —— ${ownSkip.trim()}`);
      continue;
    }

    /* 或者声明「这次属于已有那篇」。校验失败要**说出来**并继续判红 ——
       不能让一个写错的 Note-Ref 变成绿灯。 */
    const ownRef = NOTE_REF_MARKER.exec(commit.body)?.[1];
    if (typeof ownRef === 'string' && ownRef.trim() !== '') {
      const resolved = resolveNoteRef(ownRef, rules);
      if (resolved.ok) {
        console.log(`  ✔ ${commit.sha.slice(0, 7)} 关联既有笔记 ${resolved.path}（同一决定，不另立）`);
        continue;
      }
      console.error(`  ✖ ${commit.sha.slice(0, 7)} Note-Ref 无效：${resolved.reason}`);
    }
    failures.push({ sha: commit.sha, subject: commit.subject, managed: verdict.managed });
  }

  warnUnclassified([...strayDirs].sort());

  if (failures.length === 0) {
    console.log(`笔记覆盖门禁通过（${target.label}）：检查了 ${target.commits.length} 个提交，未发现缺少说明的受管改动。`);
    process.exit(0);
  }

  console.error(`✖ 有 ${failures.length} 个提交改了受管路径却没带决策笔记。`);
  console.error('  逐个提交检查：一个提交带的笔记**不能**替另一个提交顶账。');
  console.error('');
  for (const failure of failures) {
    console.error(`  ${failure.sha.slice(0, 7)}  ${failure.subject}`);
    for (const path of failure.managed) console.error(`      ${path}`);
    console.error('');
  }
  console.error('先判断这次该不该写 —— 写一篇凑数的笔记比不写更糟。三个出口：');
  console.error('  ① 确属非平凡 ⇒ amend 一篇笔记进对应提交；');
  console.error('  ② 同一个决定的后续提交 ⇒ Note-Ref: <该提交笔记根下的既有笔记路径>（不必再写一篇）；');
  console.error('  ③ 机械改动 ⇒ Note-Skip: <理由>。');
  process.exit(1);
}

/* ── 暂存区模式（本地 commit-msg 钩子）：合并看这一批 ───────────────── */
const files = target.files;
const rules = rulesFor();
const verdict = evaluate(files, rules);
const label = target.label;

if (verdict.ok) {
  warnUnclassified(verdict.stray);
  if (verdict.managed.length === 0) {
    console.log(`笔记覆盖门禁通过（${label}）：改动未命中受管路径，无需笔记。`);
  } else {
    console.log(`笔记覆盖门禁通过（${label}）：命中 ${verdict.managed.length} 个受管路径，且同批带了笔记。`);
  }
  process.exit(0);
}

/* 走到这里：有受管改动但没有笔记。看有没有显式放行。
   skipReason() 内部已只认「环境变量」与「本次提交信息」，不再回退到
   上一次提交 —— 那条回退曾导致写一次 Note-Skip 就永久开门。 */

/* 先看 Note-Ref：声明「这次属于已有那篇」。与区间模式同一套校验，
   失败时**说出来**并继续判红 —— 写错的 Note-Ref 不能变成绿灯。 */
const message = pendingCommitMessage() ?? '';
const refText = NOTE_REF_MARKER.exec(message)?.[1];
if (typeof refText === 'string' && refText.trim() !== '') {
  const resolvedRef = resolveNoteRef(refText, rules);
  if (resolvedRef.ok) {
    console.log(`笔记覆盖门禁通过（${label}）：关联既有笔记 ${resolvedRef.path}（同一决定，不另立）`);
    process.exit(0);
  }
  console.error(`✖ Note-Ref 无效：${resolvedRef.reason}`);
}

const reasonText = skipReason(message);

if (typeof reasonText === 'string' && reasonText.trim() !== '') {
  console.log(`笔记覆盖门禁通过（${label}）：已用 Note-Skip 放行 —— ${reasonText.trim()}`);
  process.exit(0);
}

explainFailure(label, verdict.managed, rules.noteDirs);
warnUnclassified(verdict.stray);
process.exit(1);
