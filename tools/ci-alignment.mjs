/**
 * 门禁对齐检查：CI 必须跑本地 `check` 链里的每一步。
 *
 * ## 为什么需要这道门禁
 *
 * 实测踩过：连续三轮加了五道门禁（`notices:check` / `md:links` /
 * `docs:bilingual` / `text:integrity` / `release:check`），全都接进了本地
 * `npm run check`，**CI 的 verify job 一道都没跑**。
 *
 * 后果比「CI 慢」严重：那五道门禁红过时 CI 毫无反应 —— 本地成了唯一防线，
 * 而本地会被人 `--no-verify`、也会忘记跑。**门禁存在但没人执行，等于没有。**
 *
 * ## 两类缺口，同一个病根
 *
 * 这道门禁原本只读 `verify.yml` 一个文件，且只做「本地 ⊆ CI」**单向包含**。
 * 于是有两类东西没人管，而它们恰好是**保护发布的那道门禁本身**：
 *
 * 1. 旧 `upstream-sync.yml` 曾握写权限、推 main 及标签，却不在判据里。
 *    实测把「合并后必须通过才允许提交」整步删掉，
 *    **整条 check 链仍然 exit 0** —— 那道门禁本身没有任何门禁在保护。
 * 2. `verify.yml` 自己的安全属性（能否在 PR 上触发、checkout 深度够不够、
 *    有没有断言「测试没写脏工作区」、权限是否被放宽）也没人问。
 *
 * 病根是同一个：**门禁只校验「自己声明的那份东西」，没人校验「门禁自己的
 * 基础设施」** —— 而后者一旦被删，删掉的那一刻不会有任何声音。
 *
 * ## 判据
 *
 * ### 1. 步骤覆盖（本地 ⊆ CI）
 *
 * 凡是判据只依赖「当前文件内容」的门禁，都必须出现在 CI 里。
 * 凡是判据依赖「本次变更范围」的（`notes:coverage` / `notes-supersession`）
 * 由 CI 用 `github.event.before..HEAD` 单独跑，**刻意不在本地链里用 `:last`**，
 * 所以它们算「已对齐」——通过下方的豁免表识别。
 *
 * 这比「CI 直接跑 npm run check」更严：后者一旦有人改了本地链却忘了同步 CI，
 * CI 仍然全绿；而本门禁会立刻红。
 *
 * ### 2. 两种 workflow，两种覆盖口径
 *
 * - `verify.yml` 是**发布前的主验证**，必须跑齐本地链的每一步（`mode: 'all'`）。
 * - `upstream-sync.yml` 是**只读的受审候选**（`mode: 'subset'`）。它没有
 *   新提交，用暂存快照及提交说明替代本地的两道 `:last`；同步和升版预览
 *   都有各自的必需校验，不能用后者替代前者。
 *
 * ### 3. 安全属性（反向：CI 自身的必要属性不能被删）
 *
 * 包含式判据看不见「把一个步骤换成 `true`」。下面几条是**断言式**的：
 * 删掉即红，且每条都对应一个真实故障模式（理由写在 workflow 注释里）。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKFLOW_DIR = join(PACKAGE_ROOT, '.github', 'workflows');

/**
 * `continue-on-error` 的**值**：唯一允许字面量 `false`。
 *
 * 这里刻意用「默认拒绝」而不是「列举所有 true 的写法」。第一版列举了
 * `true` / `True` / `"true"` / `${{ true }}`，CodeRabbit 接着就用
 * `${{ true || false }}` 绕过去了 —— 表达式是图灵完整的，列举永远补不完；
 * 而 `${{ matrix.experimental }}` 这类写法本质就是「有时把门禁降级」，
 * 本仓库的政策是门禁不许被降级，任何非 `false` 的值都该让人来解释。
 *
 * 代价：将来真要写条件降级，得先改这条判据 —— 那正是要的摩擦。
 */
const CONTINUE_ON_ERROR_VALUE_OK = /^(?:false|"false"|'false')$/;

/**
 * 候选键：可以带引号，也可以是裸标识符，后面跟冒号。
 *
 * ## 为什么不再用「键名 + 冒号」的正则
 *
 * 那个写法被 CodeRabbit 连着指出五次缺口，每次都是同一个毛病的另一面：
 * 它把「键在源码里长什么样」当成了证据，而 YAML 允许同一个键有很多长相 ——
 * 位置（行首 / 列表项 / flow 映射）、引号（无 / `"…"` / `'…'`）、
 * 以及**双引号里的转义**（`"continue\u002don-error"` 解码后就是同一个键）。
 *
 * 所以这里改成：先把候选键**解码**成真实键名，再与判据要的键名比字符串。
 * 位置、引号、转义这三个维度因此一起消失。
 *
 * 只解码 double-quoted 的转义（YAML 规范里单引号只有 `''` 一种转义，
 * 其余一律字面量）—— 这是有边界的，不是「再来一种正则」。
 *
 * ## 为什么逐行扫、而且要求前面是「键可以出现的位置」
 *
 * 第一版是全文扫的，`["'](?:…|\\|)*?["']` 里的引号跨行匹配。实测立刻炸：
 * `verify.yml` 的 shell 片段里有 `if [ "$A" = "0" ]; then`，`$A` 前面那个
 * `"` 与下一行的 `"` 被配成一对，**跨行吞掉十几行**，中间新插的
 * `continue-on-error: true` 一起消失 —— 判据看不见它，用例红在「本该红」。
 *
 * 所以：引号必须同行闭合，且键前面只能是行首、空白、`{`、`,`、`-`
 * （YAML 里键就是出现在这几种位置）。这不是在补第 N 种写法，而是把
 * 「一个键从这里开始」这条语法约束显式写出来。
 */
const YAML_KEY_ENTRY =
  /(?<=^|[\s{,\-])(?<q>["'])(?<quoted>(?:\\.|(?!\k<q>)[^\\\n])*?)\k<q>[ \t]*:|(?<=^|[\s{,\-])(?<bare>[A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:/gu;

/**
 * 解码 YAML double-quoted 标量里的转义。
 *
 * 只实现「会产生不同键名」的那几种（`\uXXXX`、`\UXXXXXXXX`、`\xXX`）与常见字符转义。
 *
 * `\U`（8 位十六进制）必须一起处理：CodeRabbit 在 PR #31 上指出
 * `"continue\U0000002don-error": true` 会被 YAML 解码成同一个键，而漏掉 `\U`
 * 的结果是**放行** —— 与本门禁「默认拒绝」的方向相反，不能按「解不出来就原样保留」处理。
 *
 * 非法码点（代理区 / 超出 U+10FFFF）会让 `String.fromCodePoint` 抛 `RangeError`，
 * 所以先判范围，超界的那个转义**原样保留**（键名对不上就是不放行，方向一致）。
 *
 * @param {string} raw 引号内的原文。
 * @returns {string} 解码后的键名。
 */
function decodeYamlQuoted(raw) {
  return raw.replace(
    /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2})|([0nt"\\/]))/g,
    (whole, u, bigU, x, simple) => {
      if (u !== undefined) return String.fromCharCode(parseInt(u, 16));
      if (bigU !== undefined) {
        const codePoint = parseInt(bigU, 16);
        if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return whole;
        return String.fromCodePoint(codePoint);
      }
      if (x !== undefined) return String.fromCharCode(parseInt(x, 16));
      if (simple === 'n') return '\n';
      if (simple === 't') return '\t';
      return simple;
    }
  );
}

/**
 * 切掉 YAML 的行尾注释（`#` 前面必须有空白，否则是值的一部分）。
 *
 * 不切会把合法写法判红：`cancel-in-progress: ${{ … == 'pull_request' }} # 仅取消 PR`
 * 的取消条件没变，但值里带上注释就过不了允许值式（CodeRabbit 在 PR #31 上指出）。
 *
 * @param {string} value 冒号右边到行尾的原文。
 * @returns {string} 去掉行尾注释后的值。
 */
function stripInlineComment(value) {
  const at = value.search(/(?:^|[ \t])#/u);
  if (at === -1) return value;
  return value.slice(0, at);
}

/**
 * 键前面那一行的前缀里，引号是不是还没闭合（= 这个「键」其实在字符串里）。
 *
 * 这是本文预测过的假红方向里最实的一个：`- run: echo "continue-on-error: x"`
 * 里那个「键」在 shell 字符串里，压根不是 YAML 键，判红会让人被迫改写命令。
 *
 * 判据刻意做得浅：只数**本行**前缀里未转义的双引号与单引号，奇数就算在字符串里。
 * 不追求正确解析 YAML（那是 Alternative ② 的路，零依赖约束下不做），只要能把
 * 「明显的字符串内命中」排除掉；拿不准时仍然判红（方向不变）。
 *
 * @param {string} text 去掉整行注释后的全文。
 * @param {number} index 匹配起点。
 * @returns {boolean} 是否落在未闭合的引号里。
 */
function insideQuotedScalar(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const prefix = text.slice(lineStart, index);
  const countUnescaped = (ch) => {
    let count = 0;
    for (let i = 0; i < prefix.length; i += 1) {
      if (prefix[i] === '\\') { i += 1; continue; }
      if (prefix[i] === ch) count += 1;
    }
    return count;
  };
  return countUnescaped('"') % 2 === 1 || countUnescaped("'") % 2 === 1;
}

/**
 * 一个键的值里，**第一个完整的标量**。
 *
 * 两个来源：
 * - 有 `${{ … }}` 时取到与之配对的 `}}`（表达式内部可以含空格与逗号，
 *   `${{ github.event_name == 'pull_request' }}` 直接按空白切会切成三段）。
 * - 否则取到第一个空白 / `,` / `}` 为止（flow 映射里后面的键从 `,` 起）。
 *
 * 为什么需要它：`cancel-in-progress` 的值原先只 `trim()`，于是 flow 映射里
 * 合法写法 `{cancel-in-progress: ${{ … }}, group: x}` 因为尾巴带 `, group: x`
 * 被判红 —— 也是本文预测过的假红方向。
 *
 * @param {string} raw 冒号右边到行尾（已剥行尾注释）。
 * @returns {string} 第一个标量的原文。
 */
function firstScalarValue(raw) {
  const value = raw.trim();
  const open = value.indexOf('${{');
  if (open !== -1) {
    const close = value.indexOf('}}', open + 3);
    if (close !== -1) return value.slice(open, close + 2);
  }
  return (value.split(/[\s,}#]/u)[0] ?? '');
}

/**
 * 扫出全篇所有键的出现处（键名已解码，值取冒号右边到行尾）。
 *
 * 值用「从 match 结束处往后取到行尾」算出来，而不是被正则一起吃掉 ——
 * 否则 flow 映射里后续的键（`{a: 1, cancel-in-progress: true}`）会被第一个
 * 匹配连值带键一起吞掉，判据就永远看不到它。
 *
 * 落在字符串里的命中直接丢掉（见 `insideQuotedScalar`）。
 *
 * @param {string} yml workflow 原文。
 * @returns {{key: string, value: string}[]} 键与值。
 */
function yamlKeyEntries(yml) {
  const bare = stripComments(yml);
  const entries = [];
  for (const match of bare.matchAll(YAML_KEY_ENTRY)) {
    if (insideQuotedScalar(bare, match.index)) continue;
    const key = match.groups.quoted !== undefined
      ? decodeYamlQuoted(match.groups.quoted)
      : match.groups.bare;
    const tail = bare.slice(match.index + match[0].length);
    entries.push({ key, value: stripInlineComment(tail.slice(0, tail.search(/\n|$/u))) });
  }
  return entries;
}

/**
 * 找出**所有**不合约定的 `continue-on-error` 出现处（空数组才是通过）。
 *
 * 键的写法一律不管（见 `yamlKeyEntries`），只看冒号右边的值是否字面量 `false`。
 *
 * 残留的误判方向：`run:` 里如果出现字符串字面量 `continue-on-error: 某个值`，
 * 会被当成真的键而判红。偏向失败（要人来解释），与政策一致。
 *
 * @param {string} yml workflow 原文。
 * @returns {string[]} 违规的「键: 值」原文。
 */
function offendingContinueOnError(yml) {
  return yamlKeyEntries(yml)
    .filter((entry) => entry.key === 'continue-on-error')
    /* 值取第一个完整标量（`false,` / `${{ … }}` 都能正确截断）。 */
    .map((entry) => ({ ...entry, value: firstScalarValue(entry.value) }))
    .filter((entry) => !CONTINUE_ON_ERROR_VALUE_OK.test(entry.value))
    .map((entry) => `continue-on-error: ${entry.value}`);
}

/**
 * `cancel-in-progress` 唯一允许的**值**：等于比较收窄到 `pull_request`。
 *
 * 同样默认拒绝。只要求「这一行里出现 `github.event_name` 与 `pull_request`」
 * 会放过语义相反的 `${{ github.event_name != 'pull_request' }}` —— 它在 push 上
 * 才取消，正好取消掉要保住的那些运行；CodeRabbit 在 PR #30 上指出的就是这个。
 * `&&` / `||` 组合不做语义推导：能自动判对的前提是有解析器，这里没有。
 */
const CANCEL_ONLY_FOR_PR =
  /^\s*\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*\}\}\s*[,}]*$/;

/**
 * 取出所有 `cancel-in-progress` 的**值**（不含键、位置、引号与转义）。
 *
 * 用 `firstScalarValue` 而不是 `trim()`：flow 映射里合法写法后面还跟着别的键
 * （`{cancel-in-progress: ${{ … }}, group: x}`），整行取值会因为尾巴带
 * `, group: x` 被判红 —— 本文预测过的假红方向之一。
 *
 * @param {string} yml workflow 原文。
 * @returns {string[]} 各处的第一个标量值。
 */
function cancelInProgressValues(yml) {
  return yamlKeyEntries(yml)
    .filter((entry) => entry.key === 'cancel-in-progress')
    .map((entry) => firstScalarValue(entry.value));
}


/**
 * 豁免：这些步骤在 CI 里有**独立**的实现（判据不同），不算缺失。
 *
 * 键是本地链里的步骤名，值说明 CI 用什么替代。
 */
const CI_ALTERNATIVES = {
  'notes:coverage:last': 'CI 用 `--range "$github.event.before..HEAD"`（覆盖整个 push 的所有提交，更准）',
  'notes:supersession:last': '同上，用 event.before 范围',
  'npm test': 'CI 有独立的「行为测试」步骤，且前后各断言一次 vendored 未被改动'
};

/* 对同步 PR 验当前内容；原 :last 两道改验暂存区，不去验未变的 HEAD。 */
const SYNC_GATES = [
  'verify', 'notes:gate', 'npm test', 'gate:fault-injection',
  'notes:coverage', 'notes:supersession', 'notices:check', 'release:check',
  'md:links', 'doc:refs', 'corpus:floor', 'publish:layout', 'board:selectors', 'ci:align',
  'docs:bilingual', 'docs:links', 'text:integrity', 'eol', 'syntax:check', 'doc:budget'
];

/**
 * 只认本仓库的单 job、分步 run: | 形态。预览也跑 verify 与记账检查，
 * 扫整个文件会让「删掉第一轮的校验」仍然通过。限定阶段、真实命令与顺序，
 * 不接受 --if-present、|| true、set +e 或用 if: always() 绕过上一步失败。
 */
function syncCandidate(yml) {
  const body = stripComments(yml).split('\n').map((l) => stripInlineComment(l).trimEnd())
    .filter(Boolean).join('\n');
  const [header, ...steps] = body.split(/(?=^      - )/m);
  const start = steps.findIndex((step) => /^        id: sync$/m.test(step));
  const [sync = '', install = '', prepare = '', gate = '', preview = '', upload = '', summary = ''] = steps.slice(start);
  const commands = (step) => step.match(/^        run: \|\n((?:          .*(?:\n|$))+)/m)?.[1]
    .trim().split(/\n +/u) ?? [];
  const run = (step, expected) => commands(step).join('\n') === expected.join('\n');
  const expectedGates = SYNC_GATES.map((name) => {
    if (name === 'npm test') return name;
    if (name === 'notes:coverage') return 'npm run notes:coverage -- --message-file "$RUNNER_TEMP/upstream-sync-candidate/COMMIT_EDITMSG"';
    return `npm run ${name}`;
  });
  const files = ['sync.patch', 'COMMIT_EDITMSG', 'REVIEW.md', 'release-preview.patch'];
  const paths = files.map((file) => '            ${{ runner.temp }}/upstream-sync-candidate/' + file);
  /* 漂移判断前只能检出和配置 Node，额外步骤不能悄悄在无漂移时执行。 */
  const ordered = start === 2 && steps.length === start + 7
    && /^      - uses: actions\/checkout@/u.test(steps[0]) && /^      - uses: actions\/setup-node@/u.test(steps[1])
    && /^jobs:\n  sync:\n    if: github\.ref == 'refs\/heads\/main'$/m.test(header)
    && /^  schedule:$/m.test(header) && /^  workflow_dispatch:$/m.test(header)
    && !yamlKeyEntries(yml).some(({ key }) => key === 'shell')
    && !yamlKeyEntries(sync).some(({ key }) => key === 'if')
    && steps.slice(start + 1).every((step) => {
      const conditions = yamlKeyEntries(step).filter(({ key }) => key === 'if');
      return conditions.length === 1 && conditions[0].value.trim() === "steps.sync.outputs.changed == 'true'";
    })
    && run(sync, [
      'node tools/sync-upstream.mjs --auto',
      'changes=$(git status --porcelain --untracked-files=all)',
      'changed=false',
      'if [ -n "$changes" ]; then changed=true; fi',
      'echo "changed=$changed" >> "$GITHUB_OUTPUT"'
    ])
    && run(install, ['npm ci', 'npx --no-install playwright-core install --with-deps chromium'])
    && run(prepare, ['npm run notices', 'node tools/prepare-upstream.mjs sync "$RUNNER_TEMP/upstream-sync-candidate"'])
    && run(gate, expectedGates)
    && run(preview, [
      'node tools/prepare-upstream.mjs preview "$RUNNER_TEMP/upstream-sync-candidate"',
      'npm run verify', 'npm run notices:check', 'npm run release:check',
      `for file in ${files.join(' ')}; do test -s "$RUNNER_TEMP/upstream-sync-candidate/$file"; done`
    ])
    && steps.filter((step) => step.includes('actions/upload-artifact@')).length === 1
    && /^        uses: actions\/upload-artifact@v\d+$/m.test(upload)
    && /^          name: upstream-sync-candidate\n          if-no-files-found: error$/m.test(upload)
    && upload.trimEnd().endsWith(['          path: |', ...paths].join('\n'))
    && /^        run: cat "\$RUNNER_TEMP\/upstream-sync-candidate\/REVIEW\.md" >> "\$GITHUB_STEP_SUMMARY"$/m.test(summary);
  return { gate, ordered };
}

/**
 * 每个 workflow 的覆盖口径。
 *
 * `mode: 'all'`    —— 必须跑齐本地链的每一步（verify.yml 是发布前的主验证）。
 * `mode: 'subset'` —— 只认该工作流显式登记的门禁，不继承 verify 的豁免。
 * 同步候选必须跑原四道硬门禁及内容、版本、归属和暂存笔记校验。
 *
 * @type {{file: string, mode: 'all'|'subset', required: string[], exempt: string[]}[]}
 */
const WORKFLOWS = [
  {
    file: 'verify.yml',
    mode: 'all',
    required: [],
    exempt: []
  },
  {
    file: 'upstream-sync.yml',
    mode: 'subset',
    required: SYNC_GATES,
    exempt: []
  }
];

/**
 * workflow 自身必须保持的安全属性。
 *
 * 这些是**断言式**判据：包含式检查看不见「把一步换成 `true`」或「把某个
 * 配置项删掉」。每条都对应一个**已经发生过或注释里写明**的故障模式。
 *
 * `verify` 为真时只在该文件里查；`false` 表示与文件无关。
 *
 * @type {{file: string, key: string, desc: string, test: (yml: string) => boolean}[]}
 */
const SAFETY = [
  {
    file: 'verify.yml',
    key: 'triggers-on-pr',
    desc: '必须在 pull_request 上触发（否则 PR 完全无门禁，本地链成为唯一防线）',
    test: (yml) => /^[^\S\n]*pull_request[^\S\n]*:/m.test(stripComments(yml))
  },
  {
    file: 'verify.yml',
    key: 'full-history-checkout',
    desc: 'checkout 必须 fetch-depth: 0（默认 depth 1 拿不到上一个 commit，'
      + '笔记覆盖门禁会退化成「查不到」而报 2）',
    test: (yml) => /^[^\S\n]*fetch-depth:[^\S\n]*0[^\S\n]*$/m.test(stripComments(yml))
  },
  {
    file: 'verify.yml',
    key: 'read-only-permissions',
    desc: 'permissions 必须是最小读权限（放宽成 write 会让被测代码有机会改仓库）',
    test: (yml) => /^[^\S\n]*contents:[^\S\n]*read[^\S\n]*$/m.test(stripComments(yml))
  },
  {
    file: 'verify.yml',
    key: 'asserts-clean-worktree',
    desc: '必须断言「测试没有写脏工作区」（fire-and-forget 副作用会在测试结束后继续写盘，'
      + '实测发生过：CI 检出后 vendored 是新的，跑完 npm test 变成旧的）',
    test: (yml) => stripComments(yml).includes('git status --porcelain')
  },
  {
    file: 'upstream-sync.yml',
    key: 'gates-before-upload',
    desc: '上游同步须在 main 上按漂移条件依次完成依赖、归属、同步候选门禁、升版预览核验，再上传并展示指南',
    test: (yml) => syncCandidate(yml).ordered
  },
  {
    file: 'upstream-sync.yml',
    key: 'no-automatic-publish',
    desc: '只生成候选，不得提交、推送、开 PR、打标签或发布',
    test: (yml) => !/\b(?:git\s+(?:commit|push|tag)|npm\s+publish|gh\s+(?:release|pr\s+create))\b/u.test(stripComments(yml))
  },
  {
    file: 'upstream-sync.yml',
    key: 'read-only-permissions',
    desc: '只允许工作流级的 contents: read，不接受附加权限或 job 覆盖',
    test: (yml) => {
      const body = stripComments(yml).split('\n').map((line) => stripInlineComment(line).trimEnd())
        .filter(Boolean).join('\n');
      return /^permissions:\n  contents: read\n(?=\S)/m.test(body)
        && yamlKeyEntries(yml).filter(({ key }) => key === 'permissions').length === 1;
    }
  },
  {
    file: 'verify.yml',
    key: 'no-continue-on-error',
    desc: '任何一步都不得带 continue-on-error: true（那等于把门禁静默降级成警告，'
      + 'CI 照样绿 —— 门禁存在但没人执行等于没有）',
    test: (yml) => offendingContinueOnError(yml).length === 0
  },
  {
    file: 'upstream-sync.yml',
    key: 'no-continue-on-error',
    desc: '不得把候选准备或校验失败降级成警告后仍上传补丁',
    test: (yml) => offendingContinueOnError(yml).length === 0
  },
  {
    file: 'verify.yml',
    key: 'has-concurrency',
    desc: '必须声明 concurrency 块（同一个 PR 上新推的提交会让旧的那次验证'
      + '白跑完并给出过期结论 —— 上游 A 用同一形态）',
    test: (yml) => concurrencyBlock(yml) !== null
  },
  {
    file: 'verify.yml',
    key: 'cancels-only-superseded-pr',
    desc: 'cancel-in-progress 不得无条件为 true：main 上的验证是「这次发布'
      + '过没过门禁」的唯一凭据（branch protection 强制要求），被下一次运行'
      + '取消掉就等于发布没有验证记录。只能按事件收窄到 pull_request。',
    test: (yml) => {
      if (concurrencyBlock(yml) === null) return false;
      /* 键的位置与引号一律不管（同 `offendingContinueOnError` 的教训），只看值。 */
      const values = cancelInProgressValues(yml);
      if (values.length === 0) return false;
      /* 只接受**等于**比较那一种值；`!=`、`&&`、`||`、裸 true 全部拒绝。 */
      return values.every((value) => CANCEL_ONLY_FOR_PR.test(value));
    }
  },
  {
    file: 'verify.yml',
    key: 'no-persisted-credentials',
    desc: '每一处 checkout 都必须 persist-credentials: false：这个 job 会跑仓库里'
      + '的脚本（npm test），脚本若能拿到可写凭据，一次「测试」就可能变成一次 push',
    test: (yml) => {
      const blocks = checkoutBlocks(yml);
      if (blocks.length === 0) return false;
      return blocks.every((block) => /persist-credentials:\s*false/.test(block));
    }
  },
  {
    file: 'upstream-sync.yml',
    key: 'has-concurrency',
    desc: '必须声明 concurrency 块，避免重复的同步任务并发生成候选',
    test: (yml) => concurrencyBlock(yml) !== null
  },
  {
    file: 'upstream-sync.yml',
    key: 'never-cancels-a-candidate',
    desc: 'cancel-in-progress 必须为 false，避免正在校验的候选被另一次同步取消',
    test: (yml) => {
      const values = cancelInProgressValues(yml);
      return concurrencyBlock(yml) !== null && values.length === 1 && values[0] === 'false';
    }
  },
  {
    file: 'upstream-sync.yml',
    key: 'no-persisted-credentials',
    desc: '须完整检出触发时的 main，不覆盖来源或保留凭据，不得传入令牌、密钥或 secrets',
    test: (yml) => {
      const blocks = checkoutBlocks(yml);
      const entries = yamlKeyEntries(yml);
      return blocks.length > 0 && blocks.every((block) =>
        /^ +persist-credentials: false *$/m.test(block) && /^ +fetch-depth: 0 *$/m.test(block))
        && entries.filter(({ key }) => key === 'persist-credentials').length === blocks.length
        && !entries.some(({ key }) => ['ref', 'repository', 'token', 'ssh-key', 'ssh-passphrase'].includes(key))
        && !/\b(?:secrets|github\.token|GITHUB_TOKEN)\b/iu.test(stripComments(yml));
    }
  }
];

/**
 * 抽出一个 workflow 里的 `concurrency:` 块。
 *
 * 两种写法都要认：
 *
 * ```yaml
 * concurrency:
 *   group: x
 *   cancel-in-progress: true
 * concurrency: {group: x, cancel-in-progress: true}   # flow 映射，一行写完
 * ```
 *
 * 只认块写法会把合法的 flow 映射判成「没有 concurrency 块」——
 * 那是本文预测过的假红方向之一，实测确实红（`has-concurrency` + `cancels-only-superseded-pr`）。
 *
 * @param {string} yml 原文。函数内部自己去掉整行注释。
 * @returns {string|null} 块内容（flow 写法时是花括号里的原文）；没有该块时返回 null。
 */
function concurrencyBlock(yml) {
  const lines = stripComments(yml).split('\n');
  /* flow 映射：`concurrency: {…}`，同一行收尾。 */
  const flow = lines.find((line) => /^\s*concurrency:\s*\{.*\}\s*$/.test(line));
  if (flow !== undefined) return flow.replace(/^\s*concurrency:\s*/u, '').trim();
  const index = lines.findIndex((line) => /^\s*concurrency:\s*$/.test(line));
  if (index === -1) return null;

  const baseIndent = lines[index].length - lines[index].trimStart().length;
  const body = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') { body.push(''); continue; }
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) break;
    body.push(line);
  }
  return body.join('\n');
}

/**
 * 抽出每一条 `uses: actions/checkout` 步骤的 `with:` 块。
 *
 * 为什么按块收而不是按行找 `persist-credentials:`：判据要问的是
 * 「**这一处** checkout 关掉凭据了吗」，而不是「文件里有没有出现过
 * persist-credentials」。按行找会漏掉「一处关掉、一处没关」的情况 ——
 * 而那正是真实故障形态（复制粘贴加了一处，忘了另一处）。
 *
 * @param {string} yml 原文。函数内部自己去掉整行注释。
 * @returns {string[]} 每个 checkout 步骤的 `with:` 块文本。
 */
function checkoutBlocks(yml) {
  const lines = stripComments(yml).split('\n');
  const blocks = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*-?\s*uses:\s*actions\/checkout/.test(lines[i])) continue;
    const baseIndent = lines[i].length - lines[i].trimStart().length;
    const body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === '') { body.push(''); continue; }
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) break;
      body.push(line);
    }
    blocks.push(body.join('\n'));
  }

  return blocks;
}

/**
 * 去掉整行注释。
 *
 * 判据必须只看**真正会被执行**的内容 —— 注释里提到 `npm run X` 不算数。
 * 故障注入实测：把某步的 `run: npm run text:integrity` 换成注释时，
 * 扫全文的实现仍判「已覆盖」而全绿。那正是本门禁要抓的那类缺陷自己漏掉了。
 *
 * ⚠️ 只删「整行都是注释」的行。行尾 `; # xxx` 这类不删 —— 多数 YAML 语义上
 * `#` 后确实是注释，但本仓库的判据不依赖它，删错反而会制造假绿。
 *
 * @param {string} yml 原文。
 * @returns {string} 去掉整行注释后的文本。
 */
function stripComments(yml) {
  return yml
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

/**
 * 抽出一个 workflow 里**真正被执行**的门禁命令。
 *
 * ## 为什么不能只用一条正则
 *
 * 两种写法都要认：
 *
 * ```yaml
 * - name: 包自检
 *   run: npm run verify            # 单行
 * - name: 门禁
 *   run: |                          # 块标量（upstream-sync 用的是这种）
 *     npm run verify
 *     npm test
 * ```
 *
 * 故障注入实测：只匹配 `^\s*run:` 单行的实现，对 `upstream-sync.yml`
 * 抽出的结果是 **`[]`** —— 那 4 步全在 `run: |` 块里。若照搬旧实现去扫
 * 所有 workflow，这个文件会被判成「一道门禁都没跑」，然后因为
 * `notices:check` 等在豁免表里而**恰好蒙对**，看起来是好的 ——
 * 但真删掉那 4 步里的 `verify` 时它会误判为「本来就是豁免的」。假绿。
 *
 * 块标量的续行是**缩进更深**的行，据此收拢。
 *
 * @param {string} yml 原文。
 * @returns {{ scripts: string[], tests: number }} `scripts` 是 `npm run X` 的 X；
 *   `tests` 是裸 `npm test` 的出现次数。
 */
export function extractGateCommands(yml) {
  const scripts = new Set();
  let tests = 0;
  const lines = stripComments(yml).split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    /* `- run: cmd` 与 `- name: x` / `  run: cmd` 都是合法写法 ——
       前者是「这一步只有命令没有名字」，很多精简的 workflow 就这么写。 */
    const inline = /^\s*(?:-\s+)?run:(.*)$/.exec(line);
    if (inline === null) continue;

    /* 单行写法：`run: npm run a && npm run b` */
    const body = [inline[1]];
    /* 块写法：`run: |` / `run: >-` 等，后续缩进更深的行都算这一条命令。 */
    if (inline[1].trim() === '' || /^[|>][-+]?\d*$/.test(inline[1].trim())) {
      const baseIndent = line.length - line.trimStart().length;
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim() === '') { body.push(''); continue; }
        const indent = next.length - next.trimStart().length;
        if (indent <= baseIndent) break;
        body.push(next);
      }
    }
    const text = body.join('\n');
    for (const m of text.matchAll(/npm run ([a-z][a-z0-9:_-]*)/g)) scripts.add(m[1]);
    /* 裸 `npm test`（不带 run）也算一道门禁，但要和 `npm run xxx` 分开算。
     *
     * ⚠️ 必须排除 `--if-present`：它的语义是「脚本不存在就跳过」，
     * 等于**没有这道门禁**，不能让未经测试的候选以「已验」名义交给维护者。
     *
     * 实测踩过：把 `npm test` 改成 `npm test --if-present`，
     * 本检查仍报「齐全」，exit 0。判据匹配了字面量，没匹配语义。 */
    const testMatches = [...text.matchAll(/(?:^|[;&|\n]\s*|\s)npm test(?![\w-])((?:\s+[^\s;&|]+)*)/g)];
    for (const m of testMatches) {
      const flags = m[1] ?? '';
      /* `--if-present` / `--if-present=true` / `-if-present` 都算「可跳过」。 */
      if (/--?if-present/.test(flags)) continue;
      tests += 1;
    }
  }
  return { scripts: [...scripts], tests };
}

/**
 * 执行**主 workflow**（`verify.yml`）的步骤覆盖检查。
 *
 * 保留这个函数名与签名，是为了不破坏既有调用方（测试与历史笔记都提到它）。
 * 它现在只是 `verifyAll()` 里的一段 —— 真正的判据见下面的 `extractGateCommands`
 * 与 `verifyAll`。
 *
 * @returns {{ steps: string[], ciHas: string[], missing: {step: string, why: string}[], extra: string[] }} 结果。
 */
export function verifyCiAlignment() {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const yml = readFileSync(join(WORKFLOW_DIR, 'verify.yml'), 'utf8');

  const localSteps = pkg.scripts.check
    .split('&&')
    .map((s) => s.trim().replace(/^npm run /, ''))
    .filter((s) => s !== '' && s !== 'npm test');

  /* CI 里真正**执行**的 `npm run X`。
   *
   * 只认会被执行的 `run:` 内容 —— 不能扫全文。
   * 故障注入实测：把某一步的 `run: npm run text:integrity` 换成一行
   * **注释**（`# 文本完整性（这里本该有 npm run text:integrity）`）时，
   * 扫全文的实现仍然判定「已覆盖」而全绿。那正是本门禁要抓的那类缺陷
   * 自己漏掉了 —— 门禁能抓别人，抓不到自己。
   *
   * 所以判据是：`npm run X` 出现在某个 `run:` 的内容里，而不是出现在任何位置。
   */
  /* `run:` 里可能有多个命令：`npm run a && npm run b`。要全部抓到。
   *
   * 第一版用 `/^\s*run:.*?npm run (\w+)/` 之类：其中的 `(?:.*&&\s*)?`
   * 是可选的而 `.*` 又能吃到行尾，于是总是只抓到**最后一个**命令，
   * 前面的被漏掉 —— CI 里用 && 写法的门禁会被误报成「缺失」，
   * 让人去改本来正确的 CI。改成「先取行、再在行内抓全部」。 */
  const { scripts } = extractGateCommands(yml);
  const ciHas = scripts;

  const missing = [];
  for (const step of localSteps) {
    if (ciHas.includes(step)) continue;
    const why = CI_ALTERNATIVES[step];
    if (why !== undefined) continue;
    missing.push({ step, why: 'CI 里找不到这一步，且没有已记录的等价替代' });
  }

  /* CI 跑了但本地链没有的 —— 只报告，不判失败。
     upstream-drift / sync:check 这类是 CI 专属，本地跑它们要么无意义
     （sync:check 本地必然一致）要么要联网。 */
  const localSet = new Set([...localSteps, ...Object.keys(CI_ALTERNATIVES)]);
  const extra = ciHas.filter((s) => !localSet.has(s));

  return { steps: localSteps, ciHas, missing, extra };
}

/**
 * 列出 `.github/workflows/` 下所有 workflow 文件名。
 *
 * 不写死文件名 —— 将来新增第三个 workflow，本门禁会自动把它纳入覆盖范围，
 * 而不是像原来那样悄悄漏掉（那正是本门禁要解决的那类事故的翻版）。
 *
 * @returns {string[]} 文件名，按字典序。
 */
export function listWorkflowFiles() {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
}

/**
 * 执行全部检查：步骤覆盖 + 安全属性。
 *
 * @returns {{
 *   steps: string[], ciHas: string[], missing: {step: string, why: string}[], extra: string[],
 *   workflows: {file: string, mode: string, missing: {step: string, why: string}[]}[],
 *   unsafe: {file: string, key: string, desc: string}[],
 *   unknown: string[]
 * }} 结果。
 */
export function verifyAll() {
  const localSteps = verifyCiAlignment().steps;
  const files = listWorkflowFiles();

  /* 没登记的 workflow：不猜它的口径，但要**说出来**。
     静默放行正是本门禁最初的病根（门禁在 CI 里缺席却没人知道）。 */
  const unknown = files.filter((f) => !WORKFLOWS.some((w) => w.file === f));

  const workflows = [];
  const unsafe = [];

  for (const spec of WORKFLOWS) {
    const file = join(WORKFLOW_DIR, spec.file);
    /* ⚠️ 登记在册的 workflow 不见了 —— 必须判失败，且**不能抛异常**。
       抛异常虽然也是非零退出码，但给出的是栈而不是判据输出；
       本仓库的硬约束是「脚本缺失、超时算失败，但不得降级为通过」，
       所以这里显式判红并说清楚是哪一步没得验。 */
    if (!existsSync(file)) {
      unsafe.push({
        file: spec.file,
        key: 'workflow-missing',
        desc: '登记在册的 workflow 文件不存在 —— 无法验证它跑没跑门禁（删掉它会让保护彻底消失）'
      });
      workflows.push({ file: spec.file, mode: spec.mode, missing: [] });
      continue;
    }
    const found = readFileSync(file, 'utf8');
    /* 预览里碰巧有同名命令，不能算同步快照已经验过。 */
    const { scripts, tests } = extractGateCommands(spec.mode === 'subset' ? syncCandidate(found).gate : found);

    /* mode 'all'   —— 本地链每一步都要在（CI_ALTERNATIVES 已登记的除外）。
       mode 'subset' —— 只要 required 里的都在。

       ⚠️ 两种口径的豁免来源**必须分开**，不能共用：
       `CI_ALTERNATIVES['npm test']` 那条说的是「verify.yml 里 npm test 有独立
       的、判据更强的步骤（前后各断言一次 vendored 未被改动）」，而
       upstream-sync.yml 里就是一行裸 `npm test`，没有任何额外断言。
       共用豁免表会让 subset 模式把 `npm test` 永久豁免掉 ——
       故障注入实测：删掉那行 `npm test` 后整条链仍然 exit 0。
       所以 subset 只认自己的 `spec.exempt`。 */
    const have = new Set(scripts);
    if (tests > 0) have.add('npm test');
    const wanted = spec.mode === 'all' ? localSteps : spec.required;
    const exempt = new Set(spec.mode === 'all'
      ? [...spec.exempt, ...Object.keys(CI_ALTERNATIVES)]
      : spec.exempt);

    const wfMissing = [];
    for (const step of wanted) {
      if (have.has(step)) continue;
      if (exempt.has(step)) continue;
      wfMissing.push({
        step,
        why: spec.mode === 'all'
          ? `${spec.file} 里找不到这一步，且没有已记录的等价替代`
          : `${spec.file} 的同步候选缺少这一步（升版预览的同名命令不算）`
      });
    }
    workflows.push({ file: spec.file, mode: spec.mode, missing: wfMissing });

    for (const rule of SAFETY) {
      if (rule.file !== spec.file) continue;
      if (!rule.test(found)) unsafe.push({ file: rule.file, key: rule.key, desc: rule.desc });
    }
  }

  const primary = verifyCiAlignment();
  return {
    steps: primary.steps,
    ciHas: primary.ciHas,
    missing: primary.missing,
    extra: primary.extra,
    workflows,
    unsafe,
    unknown,
    readOnly: verifyReadOnlyChain()
  };
}

/* ── CLI ──────────────────────────────────────────────────────────────── */

/**
 * 去掉 JS 源码里的注释，只留可执行部分。
 *
 * 为什么需要：`verifyReadOnlyChain()` 要在工具源码里找「它真的解析了 `--check`」，
 * 而**注释里提到某个参数不构成解析**。本函数自己的说明文字里就有
 * `argv.includes('--check')` 这个例子，不剥注释的话判据会把自己的文档当证据。
 *
 * 这是粗粒度剥法（不区分字符串字面量里出现的 `//`），对本用途够用：
 * 误剥只会让判据更保守（漏认一个只读模式），不会造成假绿。
 *
 * @param {string} source JS 源码。
 * @returns {string} 去掉注释后的源码。
 */
function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

/**
 * 检查链里的命令行**不许裸跑带只读模式的工具**。
 *
 * ## 这个缺口是怎么发现的
 *
 * 2026-10-23 我为了看「每个 CLI 裸跑会输出什么」，把 `tools/` 下 16 个工具逐个
 * `node tools/x.mjs` 跑了一遍。结果其中两个**就地改了仓库**：
 *
 *   - `tools/bump-version.mjs` → `package.json` 的 `0.8.0` 变成 `0.8.1`；
 *   - `tools/sync-upstream.mjs` → 重写 `upstream.json` 的 `syncedAt` 时间戳。
 *
 * 探针本身是我的操作失误（`git checkout --` 已还原）。但它暴露的真问题是：
 * **`--check` 这种只读模式存在，但用不用它是靠人记得**。`package.json` 的 `check`
 * 链里只要有人把 `node tools/notices.mjs --check` 写成 `node tools/notices.mjs`，
 * 那道「检查」就会一边检查一边改仓库 —— 而它**仍然 exit 0**，CI 全绿。
 *
 * ## 判据
 *
 * 从 `check` / `check:full` 出发递归展开 `npm run` 引用，收集每条 `node tools/*.mjs`
 * 命令行；若该工具的源码**声明了** `--check`（说明它有只读模式），命令行就必须带
 * `--check`。工具没有 `--check` 时不判（它本来就只读，判了是噪音）。
 *
 * 不判「工具是否真的只读」—— 那需要跑它并比较整棵树，属于另一类判据
 * （`tools/sync-upstream.test.mjs` 的零写入用例就是那种）；这里只判**用没用对模式**。
 *
 * @returns {{ commands: number, problems: { script: string, tool: string, why: string }[] }} 结果。
 */
export function verifyReadOnlyChain() {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts ?? {};
  /** 从入口脚本开始递归展开，避免手写「当前 check 链有哪几步」。 */
  const pending = ['check', 'check:full'];
  const expanded = new Set();
  const commands = [];

  while (pending.length > 0) {
    const name = pending.shift();
    if (expanded.has(name)) continue;
    expanded.add(name);
    const body = scripts[name];
    if (typeof body !== 'string') continue;
    for (const m of body.matchAll(/npm run ([a-z][a-z0-9:_-]*)/g)) pending.push(m[1]);
    for (const m of body.matchAll(/node\s+(tools\/[A-Za-z0-9._-]+\.mjs)([^&|;]*)/g)) {
      commands.push({ script: name, tool: m[1], args: m[2] ?? '' });
    }
  }

  const problems = [];
  for (const { script, tool, args } of commands) {
    const abs = join(PACKAGE_ROOT, tool);
    /* 工具文件不存在时**跳过**，不判红。
       理由：那种情况下 `npm run check` 自己就会因为「找不到模块」失败，
       在这里再报一次是重复；而用例的沙箱只复制它关心的文件，
       逐个复制 20 个工具会让每条用例都变慢，还会把噪音混进断言里。
       代价（已在用例里接受）：沙箱里这条判据只对**被复制进来的**工具生效。 */
    if (!existsSync(abs)) continue;
    const source = stripJsComments(readFileSync(abs, 'utf8'));
    /* 只认「真的解析了这个参数」的写法：`argv.includes('--check')` 或 `arg === '--check'`。
       ⚠️ 两道保险，都是被自己的假红逼出来的：
       1. 不能退到「源码里出现过 `--check` 这个字符串」—— 实测这样会把 `tools/eol.mjs`
          （注释里在讲上游的 `git diff --cached --check`）、`tools/syntax-check.mjs`
          （`execPath, ['--check', …]` 是**给 eslint 的**）全判成「有只读模式」，真仓库当场红三处。
       2. 必须先把注释剥掉 —— 本函数的注释里就写着 `argv.includes('--check')` 这个例子，
          不剥的话这条判据会把**自己**判成有只读模式（实测红在这里，很滑稽但确实是漏洞：
          注释不是可执行证据）。 */
    /* `(?<![!])` 是为了不把 `!== '--check'` / `!= '--check'` 当成「有只读模式」——
       那种写法恰恰是**排除**这个参数。 */
    if (!/\.(?:includes|indexOf)\(\s*['"`]--check['"`]|(?<![!])(?:===|==)\s*['"`]--check['"`]/.test(source)) continue;
    if (/\s--check\b/.test(args)) continue;
    problems.push({
      script,
      tool,
      why: `${tool} 有 --check（只读）模式，但「${script}」里的命令行没带它 —— `
        + '这个工具裸跑会写盘，等于检查期间改仓库，而它仍会 exit 0'
    });
  }

  return { commands: commands.length, problems };
}

function main() {
  const result = verifyAll();
  const enforced = result.steps.filter((s) => CI_ALTERNATIVES[s] === undefined);

  const wfMissing = result.workflows.flatMap((w) =>
    w.missing.map((m) => ({ ...m, file: w.file })));
  /* 未登记的 workflow 只**报出来**，不判失败。
     判失败的理由不成立：新增一个纯发布/纯通知型 workflow（比如只发 release 通知）
     不该被逼着登记一堆它根本不需要跑的门禁。那会让人为了过门禁而乱填豁免，
     反而稀释这张表的可信度。
     ⚠️ 但也不能静默 —— 静默正是本门禁最初的病根。 */
  const problems = result.missing.length + wfMissing.length + result.unsafe.length
    + result.readOnly.problems.length;

  if (problems === 0) {
    console.log(
      `门禁对齐通过：本地 check 链的 ${enforced.length} 道内容型门禁都在 verify.yml 里`
      + `${enforced.length === 0 ? '' : `（另有 ${result.steps.length - enforced.length} 道由 CI 用独立判据覆盖）`}。`
    );
    for (const w of result.workflows) {
      console.log(`  ✔ ${w.file}：${w.missing.length === 0 ? '必需门禁齐全' : `${w.missing.length} 处缺失`}`);
    }
    if (result.unsafe.length === 0) console.log(`  ✔ ${SAFETY.length} 条 CI 安全属性均未被删改`);
    console.log(`  ✔ check 链里 ${result.readOnly.commands} 条工具命令都用了只读模式（有 --check 的都带上了）`);
    if (result.unknown.length > 0) {
      console.log(`  ⚠ 未登记覆盖口径的 workflow：${result.unknown.join(', ')}（不判失败，但需人工确认）`);
    }
    process.exit(0);
  }

  if (result.missing.length > 0) {
    console.error(`门禁未对齐：${result.missing.length} 道本地门禁没有在 CI 里执行`);
    for (const { step, why } of result.missing) {
      console.error(`  ✖ ${step}`);
      console.error(`      ${why}`);
    }
    console.error('');
    console.error('  后果：那道门禁红过时 CI 毫无反应 —— 本地成了唯一防线，');
    console.error('  而本地会被人 --no-verify、也会忘记跑。');
    console.error('');
    console.error('  修：把该步骤加进 .github/workflows/verify.yml 的 verify job。');
    console.error('      若 CI 用的是更强的判据（如用 event.before 覆盖整个 push），');
    console.error('      请在 tools/ci-alignment.mjs 的 CI_ALTERNATIVES 里登记理由。');
  }

  if (wfMissing.length > 0) {
    console.error('');
    console.error(`门禁未对齐：${wfMissing.length} 道 workflow 缺少它必须执行的步骤`);
    for (const { file, step, why } of wfMissing) {
      console.error(`  ✖ ${file}：${step}`);
      console.error(`      ${why}`);
    }
  }

  if (result.unsafe.length > 0) {
    console.error('');
    console.error(`CI 安全属性被删改：${result.unsafe.length} 处`);
    for (const { file, key, desc } of result.unsafe) {
      console.error(`  ✖ ${file}：${key}`);
      console.error(`      ${desc}`);
    }
    console.error('');
    console.error('  这类删除不会被「本地 ⊆ CI」发现 —— 包含式判据看不见「把一步换成 true」。');
  }

  if (result.readOnly.problems.length > 0) {
    console.error('');
    console.error(`check 链里有 ${result.readOnly.problems.length} 处漏了只读模式`);
    for (const { script, tool, why } of result.readOnly.problems) {
      console.error(`  ✖ ${tool}（在脚本「${script}」里）`);
      console.error(`      ${why}`);
    }
    console.error('');
    console.error('  修：命令行补上 --check。');
    console.error('      实测过的代价：裸跑 tools/bump-version.mjs 会把版本号 +1，');
    console.error('      裸跑 tools/sync-upstream.mjs 会重写 upstream.json 的时间戳。');
  }

  if (result.unknown.length > 0) {
    console.error('');
    console.error(`⚠ 以下 workflow 未登记覆盖口径，本门禁没有检查它：`);
    for (const file of result.unknown) console.error(`  ? ${file}`);
    console.error('  请在 tools/ci-alignment.mjs 的 WORKFLOWS 里登记它该跑哪些步，或写明为何不需要。');
  }

  process.exit(1);
}

const invokedDirectly = process.argv[1] !== undefined
  && process.argv[1].replace(/\\/g, '/').endsWith('/tools/ci-alignment.mjs');
if (invokedDirectly) main();
