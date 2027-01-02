/**
 * Supersession 检查的测试。
 *
 * 这条门禁借鉴 `deepseek-ai/deepseek-harness` 的硬规则：
 * **Every new Agent Note triggers a supersession check.**
 * 本插件原先完全没有这个机制 —— 实测 11 篇笔记只有 3 篇有互链，
 * 不是因为作者懒，而是**没有任何东西提醒他去看**。
 *
 * 测的重点是三件事：
 *   1. 新增笔记没声明关系 → **必须红**（这是门禁存在的唯一理由）；
 *   2. 三种合法路径（相对链接 / Independent 声明 / proposed·rejected 豁免）→ 必须绿；
 *   3. 无法判定时退出码 2，绝不能当成通过。
 *
 * 每条断言都跑真实子进程、拿真实退出码。
 */
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(PACKAGE_ROOT, 'tools', 'notes-supersession.mjs');
const NODE = process.execPath;
const CONFIG = '.agents/notes-coverage.json';
const HEADER = '# Agent Note: 决策\n\nStatus: implemented\n\n';

/**
 * 造一个带门禁脚本的临时 git 仓库。
 *
 * @returns {string} 仓库目录。
 */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'an-supersede-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  git('init', '-q');
  git('config', 'user.email', 'probe@example.test');
  git('config', 'user.name', 'probe');
  git('config', 'commit.gpgsign', 'false');
  /* 关掉行尾转换：测试断言的是「git diff 的内容」，而行尾转换会污染它。
     并行时 git 对同一批文件做 stat 检查会互相失效 → 打出 CRLF warning →
     warning 混进 diff 输出 → 解析失败（表现为文件级 test failed，没有断言）。
     这不是为本机绕过：CI 是 ubuntu（autocrlf 本就 false），
     加上这行是让所有平台看到同一份 diff。 */
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(dir, 'tools'), { recursive: true });
  /* 直接拷脚本：测的必须是 pre-commit / CI 会跑的那份代码。 */
  execFileSync(NODE, ['-e', `
    const {copyFileSync}=require('node:fs');
    copyFileSync(${JSON.stringify(SCRIPT)}, ${JSON.stringify(join(dir, 'tools', 'notes-supersession.mjs'))});
  `], { windowsHide: true });
  /* 一篇既有笔记，供链接引用。 */
  mkdirSync(join(dir, '.agents', 'notes', 'implemented', 'process'), { recursive: true });
  writeFileSync(
    join(dir, '.agents', 'notes', 'implemented', 'process', '2026-01-01-old.md'),
    '# Agent Note: old\n\nStatus: implemented\n\n## Problem\nx\n', 'utf8'
  );
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return dir;
}

/**
 * 跑门禁，返回退出码与输出。
 *
 * @param {string} dir 仓库目录。
 * @param {string[]} [args] 额外参数。
 * @param {string} [cwd] 调用脚本的工作目录，默认从仓库根调用。
 * @returns {{ code: number, out: string }} 结果。
 */
function run(dir, args = [], cwd = dir) {
  const r = spawnSync(NODE, [join(dir, 'tools', 'notes-supersession.mjs'), ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env }
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/**
 * 在仓库里造一篇新增笔记并暂存。
 *
 * @param {string} dir 仓库目录。
 * @param {string} rel 相对路径。
 * @param {string | Buffer} body 正文或原始配置字节。
 */
function stageNote(dir, rel, body) {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body, 'utf8');
  execFileSync('git', ['add', rel], { cwd: dir, encoding: 'utf8', windowsHide: true });
}

/** 用同一批实物分别验证索引和提交区间；只在临时仓库里提交。 */
function runBoth(dir, cwd = dir) {
  const staged = run(dir, [], cwd);
  execFileSync('git', ['commit', '-q', '-m', 'check relations'], { cwd: dir, windowsHide: true });
  return [staged, run(dir, ['--range', 'HEAD~1..HEAD'], cwd)];
}

for (const declared of [false, true]) {
  test(`supersession: diff.relative 开启时从子目录${declared ? '核对新增笔记数' : '逐篇报告缺失声明'}`, () => {
    const dir = makeRepo();
    try {
      const cwd = join(dir, '客户端', '测试 入口');
      mkdirSync(cwd, { recursive: true });
      execFileSync('git', ['config', 'diff.relative', 'true'], { cwd: dir, windowsHide: true });
      const notes = [
        ['.agents/notes/implemented/process/2026-02-01-新 流程.md', '[旧](2026-01-01-old.md)'],
        ['.agents/notes/implemented/feature/2026-02-02-入口.md', 'Independent: 新的客户端入口']
      ];
      for (const [path, relation] of notes) stageNote(dir, path, HEADER + (declared ? relation : ''));
      for (const { code, out } of runBoth(dir, cwd)) {
        assert.equal(code, declared ? 0 : 1, out);
        if (declared) {
          assert.ok(out.includes(`：${notes.length} 篇新笔记`), out);
        } else {
          for (const [path] of notes) assert.ok(out.includes(path), `${path} 未被点名：${out}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('supersession: 新增笔记没声明关系 → 必须红', () => {
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\n## Problem\nx\n');
    const { code, out } = run(dir);
    assert.equal(code, 1, `新增笔记没声明关系时必须拦下，实际 exit=${code}\n${out}`);
    assert.match(out, /没有声明|关系/, '诊断必须说明缺什么');
    assert.match(out, /Independent:/, '必须给出「确实无关」的做法');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 用相对链接指向既有笔记 → 通过', () => {
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\n'
      + '见 [2026-01-01-old.md](2026-01-01-old.md)。\n');
    assert.equal(run(dir).code, 0, '有相对链接就该放行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 译文链接核对快照中的主篇，不要求译文存在或使用笔记标题', () => {
  const dir = makeRepo();
  const folder = '.agents/notes/implemented/process';
  try {
    stageNote(dir, `${folder}/2026-01-01-old.zh.md`, '# 旧流程的中文译文');
    stageNote(dir, `${folder}/2026-12-30-同批.md`, HEADER + '[译文](2026-01-01-old.zh.md)');
    stageNote(dir, `${folder}/2026-12-31-引用.md`, HEADER + '[同批](../process/2026-12-30-同批.zh.md?lang=zh#问题)');
    writeFileSync(join(dir, folder, '2026-01-01-old.md'), '# 工作区已不是笔记');
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 0, out);
      assert.ok(out.includes('：2 篇新笔记'), out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 译文的笔记标题不能代替缺失或无效的主篇，也不能让自链通过', () => {
  const dir = makeRepo();
  const folder = '.agents/notes/implemented/process';
  const cases = [
    ['missing', '2026-12-31-old'], ['invalid', '2026-01-01-old'], ['self', '2026-12-31-self']
  ];
  try {
    stageNote(dir, `${folder}/2026-01-01-old.md`, '# 普通说明');
    stageNote(dir, '.agents/notes/implemented/feature/2026-12-31-old.md', HEADER + 'Independent: 同名但不同分类');
    writeFileSync(join(dir, folder, '2026-12-31-old.md'), HEADER); // 只在工作区有同路径主篇。
    const sources = cases.map(([name, target]) => {
      const path = `${folder}/2026-12-31-${name}.md`;
      stageNote(dir, `${folder}/${target}.zh.md`, HEADER);
      stageNote(dir, path, HEADER + `[译文](./${target}.zh.md#问题)`);
      return path;
    });
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 1, out);
      for (const path of sources) assert.ok(out.includes(path), `${path} 未被点名：${out}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: markdown 的三种合法链接写法都要认', () => {
  /* 实测确认过：原正则只认 `[a](b.md)`，漏掉后两种合法写法 ——
     于是「写了链接却被判没有」，而提示让人去加链接，他明明已经加了。
     这类误报最伤信任：人会开始怀疑门禁在乱报。 */
  const forms = [
    ['行内注释字面量', '`<!--` [x](2026-01-01-old.md)'],
    ['普通', '[2026-01-01-old.md](2026-01-01-old.md)'],
    ['尖括号包裹（路径含空格时必须这样写）', '[x](<2026-01-01-old.md>)'],
    ['带标题', '[x](2026-01-01-old.md "旧笔记")'],
    ['带锚点', '[x](2026-01-01-old.md#problem)']
  ];
  for (const [label, link] of forms) {
    const dir = makeRepo();
    try {
      stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
        `# Agent Note: new\n\nStatus: implemented\n\n见 ${link}。\n`);
      assert.equal(run(dir).code, 0, `${label} 的写法应被认作相对链接`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('supersession: 文件名中的单层成对括号和编码写法等价，链接仍需闭合', () => {
  const dir = makeRepo();
  const folder = '.agents/notes/implemented/process';
  const file = '2026-12-29-方案(二).md';
  // 看板的 encodeURIComponent 样本只编码中文，另测显式编码的圆括号。
  const names = [file, encodeURIComponent(file), file.replace('(', '%28').replace(')', '%29')];
  try {
    stageNote(dir, `${folder}/${file}`, HEADER + 'Independent: 另一项决定');
    for (const [index, name] of names.entries()) {
      stageNote(dir, `${folder}/2026-12-30-${index}.md`, HEADER + `[第二方案](./${name}?view=full#problem)`);
    }
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 0, out);
      assert.ok(out.includes(`：${names.length + 1} 篇新笔记`), out);
    }

    const unclosed = `${folder}/2026-12-31-unclosed.md`;
    stageNote(dir, unclosed, HEADER + `[缺结束括号](./${file}?view=full#problem`);
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 1, out);
      assert.ok(out.includes(unclosed), out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 外部 URL 不算「与既有笔记的关系」', () => {
  /* 反向：链接到外网不该被当成「查过既有笔记」。
     否则一句 `见 [文档](https://example.com/x.md)` 就能过门禁。 */
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\n见 [外部](https://example.com/x.md)。\n');
    assert.equal(run(dir).code, 1, '外部 URL 不能充当与既有笔记的关系');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 自链、非笔记、未收录路径和代码示例都不能代替另一篇笔记', () => {
  const dir = makeRepo();
  const rel = '.agents/notes/implemented/process/2026-02-01-new.md';
  const old = '2026-01-01-old.md';
  const body = '# Agent Note: new\n\nStatus: implemented\n\n';
  try {
    stageNote(dir, 'README.md', '# 项目说明');
    stageNote(dir, '.agents/notes-backup/implemented/process/' + old, body);
    stageNote(dir, '.agents/notes/implemented/process/2026-01-02-not-a-note.md', '# 其他文档\nIndependent: 独立说明');
    writeFileSync(join(dir, '.agents/notes/implemented/process/2026-01-03-untracked.md'), body);
    for (const invalid of [
      '[自己](./2026-02-01-new.md#decision)', '[别名](../process/2026-02-01-new.md)',
      '[不存在](2026-01-02-missing.md)', '[未暂存](2026-01-03-untracked.md)',
      '[根目录说明](../../../../README.md)', `[同前缀](../../../notes-backup/implemented/process/${old})`,
      '[不是笔记](2026-01-02-not-a-note.md)', `![图片](${old})`, '`[例子](2026-01-01-old.md)`',
      '```md\nIndependent: 仅示例\n[例子](2026-01-01-old.md)\n```', '<!-- Independent: 示例 -->'
    ]) {
      stageNote(dir, rel, body + invalid);
      const { code, out } = run(dir);
      assert.equal(code, 1, `${invalid} 不应放行：${out}`);
      assert.ok(out.includes(rel), '必须明确指出未声明关系的笔记');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 正文接受中文编码、空格和锚点，引用及围栏之后的真链接仍有效', () => {
  const dir = makeRepo();
  const links = [
    '> 见 [同批](../feature/2026-01-02-有%20空格.md#决策)',
    '[同批](../feature/2026-01-02-%E6%9C%89%20%E7%A9%BA%E6%A0%BC.md?lang=zh#决策)',
    '> ~~~md\n> 示例\n> ~~~\n[正文](2026-01-01-old.md)',
    '> ```md\n> 未闭合的引用围栏\n\n[正文](2026-01-01-old.md)',
    '- 复核依据：\n  - 与既有决定一致：\n    [旧](2026-01-01-old.md)',
    '- ```md\n  示例\n  ```\n[旧](2026-01-01-old.md)',
    '- > 见 [旧](2026-01-01-old.md)',
    '- > `未闭合的标记\n  >\n  > [旧](2026-01-01-old.md)`',
    '- 正文\n  - 见下\n\n    > [旧](2026-01-01-old.md)',
    '- > ```md\n  > 示例\n  > ```\n  > [旧](2026-01-01-old.md)',
    '- > ~~~md\n  > 未闭合\n  [旧](2026-01-01-old.md)',
    '- > ~~~md\n  > 未闭合\n- [旧](2026-01-01-old.md)',
    '\\![正文](2026-01-01-old.md)', '\\\\[正文](2026-01-01-old.md)'
  ];
  try {
    stageNote(dir, '.agents/notes/implemented/feature/2026-01-02-有 空格.md', HEADER + 'Independent: 另一项决定');
    for (const [index, link] of links.entries()) {
      stageNote(dir, `.agents/notes/implemented/process/2026-02-01-valid-${index}.md`, HEADER + link);
    }
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 0, out);
      assert.ok(out.includes(`${links.length + 1} 篇新笔记`), out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 缩进、引用围栏、转义、非正文声明与无效编码不构成关联', () => {
  const dir = makeRepo();
  const link = '[例子](2026-01-01-old.md)';
  const examples = {
    indent: `    ${link}`, tab: `\t${link}`, mixed: `  \t${link}`, quotedIndent: `>     ${link}`,
    quotedFence: '> ```md\n> ' + link + '\n> ```',
    nestedFence: `> > ~~~md\n> > ${link}\n> > ~~~`,
    listFence: '- ```md\n  ' + link + '\n  ```',
    nestedListFence: `- 示例：\n  - ~~~md\n    ${link}\n    ~~~`,
    listQuote: `- > ~~~md\n  > ${link}\n  > ~~~`,
    listQuoteTicks: '- > ```md\n  > ' + link + '\n  > ```',
    nestedListQuote: `- 示例：\n  - 引文：\n\n    > ~~~md\n    > ${link}\n    > ~~~`,
    quoteListQuote: `> 1. > ~~~md\n>    > ${link}\n>    > ~~~`,
    quotedMarkerInCode: `- > ~~~md\n  > > ~~~\n  > ${link}\n  > ~~~`,
    listQuoteReason: '- > Independent: 仅示例', listQuoteIndent: `- >     ${link}`,
    listCode: `- 示例：\n\n      ${link}`,
    quotedReason: '> Independent: 这是引文', comment: '<!--\nIndependent: 这是注释\n-->',
    codeReason: '``示例\nIndependent: 这是代码\n``',
    codeAfterPair: '\\\\`' + link + '`', escapedEnd: '[例子\\](2026-01-01-old.md)',
    escaped: `\\${link}`, image: `!${link}`,
    reference: '[例子][id]\n\n[id]: 2026-01-01-old.md',
    double: '[例子](../feature/2026-01-02-有%2520空格.md)', control: '[例子](%01/../2026-01-01-old.md)',
    invalid: '[例子](%ZZ/../2026-01-01-old.md)', absolute: '[例子](%2F2026-01-01-old.md)',
    scheme: '[例子](file%3A/../2026-01-01-old.md)', backslash: '[例子](%5C/../2026-01-01-old.md)'
  };
  try {
    stageNote(dir, '.agents/notes/implemented/feature/2026-01-02-有 空格.md', HEADER + 'Independent: 另一项决定');
    const paths = Object.entries(examples).map(([name, text]) => {
      const path = `.agents/notes/implemented/process/2026-02-01-${name}.md`;
      stageNote(dir, path, HEADER + text);
      return path;
    });
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 1, out);
      assert.deepEqual(paths.filter(path => !out.includes(path)), [], '所有反例必须在诊断中逐篇列出');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 说明与翻译旁挂无需声明，其他新增文件仍逐篇检查', () => {
  const dir = makeRepo();
  const root = '.agents/notes';
  const guides = [
    `${root}/README.md`, `${root}/使用说明.md`, `${root}/implemented/AGENTS.md`,
    `${root}/implemented/CLAUDE.md`, `${root}/archived/AGENTS.md`,
    `${root}/implemented/process/2026-01-01-old.zh.md`,
    '决策/archived/process/2026-01-01-old.zh.md', '决策/implemented/CLAUDE.md'
  ];
  const checked = [
    `${root}/implemented/README.md`, `${root}/implemented/process/AGENTS.md`,
    `${root}/archived/CLAUDE.md`, '决策/implemented/process/2026-01-03-new.md'
  ];
  try {
    stageNote(dir, CONFIG, JSON.stringify({ noteDirs: [root, './决策/'] }));
    for (const path of guides) stageNote(dir, path, '目录说明或翻译');
    const onlyGuides = run(dir);
    assert.equal(onlyGuides.code, 0, onlyGuides.out);
    assert.match(onlyGuides.out, /没有新增笔记/);

    for (const path of checked) stageNote(dir, path, HEADER);
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 1, out);
      for (const path of checked) assert.ok(out.includes(path), out);
      for (const path of guides) assert.ok(!out.includes(path), out);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 暂存和历史区间的目录配置不跟随工作区或当前 HEAD', () => {
  const dir = makeRepo();
  const commit = message => execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir, windowsHide: true });
  const standard = '.agents/notes/implemented/process/2026-02-01-default.md';
  const custom = 'proposed/决策 文档/implemented/process/2026-02-02-custom.md';
  const config = JSON.stringify({ noteDirs: ['./proposed/决策 文档/'] }); // 目录名不是笔记的生命周期。
  try {
    stageNote(dir, standard, HEADER);
    writeFileSync(join(dir, CONFIG), config); // 未跟踪配置不能覆盖索引的默认根。
    const stagedDefault = run(dir);
    commit('default notes');

    stageNote(dir, CONFIG, config);
    stageNote(dir, custom, HEADER);
    writeFileSync(join(dir, CONFIG), '{}'); // 暂存了自定义目录，磁盘改回默认。
    const stagedCustom = run(dir);
    commit('custom notes');

    stageNote(dir, CONFIG, '{}');
    commit('restore default');
    writeFileSync(join(dir, CONFIG), '{'); // 工作区损坏不应污染历史检查。
    for (const [path, { code, out }] of [
      [standard, stagedDefault], [custom, stagedCustom],
      [standard, run(dir, ['--range', 'HEAD~3..HEAD~2'])],
      [custom, run(dir, ['--range', 'HEAD~2...HEAD~1'])]
    ]) {
      assert.equal(code, 1, `${path} 必须被拦下：${out}`);
      assert.ok(out.includes(path), out);
    }
    const result = run(dir, ['--range', 'HEAD~2..HEAD']);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /没有新增笔记/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 快照配置损坏或目录无效即退出 2，不能被工作区修正或无新增笔记掩盖', () => {
  const dir = makeRepo();
  try {
    for (const config of [
      '{', 'null', '[]', '{"sourceDirs":1}', '{"noteDirs":"决策"}', '{"noteDirs":[null]}',
      '{"noteDirs":[]}', '{"noteDirs":[" "]}', '{"noteDirs":["../outside"]}'
    ]) {
      stageNote(dir, CONFIG, config);
      writeFileSync(join(dir, CONFIG), '{}');
      for (const { code, out } of runBoth(dir)) {
        assert.equal(code, 2, `${config}：${out}`);
        assert.ok(out.includes(CONFIG), out);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 目录配置按原始 UTF-8 字节校验，暂存与区间均拒绝损坏编码', () => {
  const dir = makeRepo();
  const path = '决策/implemented/process/2026-01-02-new.md';
  const valid = JSON.stringify({ noteDirs: ['决策', '合法\uFFFD'] });
  try {
    stageNote(dir, path, HEADER);
    stageNote(dir, CONFIG, valid);
    const control = run(dir);
    assert.equal(control.code, 1, control.out);
    assert.ok(control.out.includes(path), control.out);

    // 只把“决策”换成 GBK 字节；其余 JSON 不变，工作区仍是合法 UTF-8。
    const [prefix, suffix] = valid.split('决策');
    stageNote(dir, CONFIG, Buffer.concat([
      Buffer.from(prefix), Buffer.from([0xbe, 0xf6, 0xb2, 0xdf]), Buffer.from(suffix)
    ]));
    writeFileSync(join(dir, CONFIG), valid);
    const results = runBoth(dir);
    assert.deepEqual(results.map(r => r.code), [2, 2], results.map(r => r.out).join('\n'));
    for (const { out } of results) {
      assert.ok(out.includes(CONFIG), out);
      assert.match(out, /UTF-8/i);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 配置名下有跟踪文件时不能把目录当作缺省配置', () => {
  const dir = makeRepo();
  try {
    stageNote(dir, `${CONFIG}/nested`, '{}');
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 2, out);
      assert.match(out, /普通文件/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 配置是符号链接时拒绝读取，即使工作区是合法 JSON 文件', () => {
  const dir = makeRepo();
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  try {
    stageNote(dir, CONFIG, '{}');
    // 只在临时索引设链接模式，不依赖平台创建符号链接的权限。
    const oid = git('rev-parse', `:${CONFIG}`).trim();
    git('update-index', '--cacheinfo', `120000,${oid},${CONFIG}`);
    for (const { code, out } of runBoth(dir)) {
      assert.equal(code, 2, out);
      assert.match(out, /普通文件/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 自定义目录下同批关联，暂存与区间检查都不借用工作区正文和目标', () => {
  const dir = makeRepo();
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  const from = '决策/implemented/process/2026-02-01-new.md';
  const to = '决策/implemented/feature/2026-01-02-有 空格.md';
  const body = '# Agent Note: 决策\n\nStatus: implemented\n\n';
  try {
    stageNote(dir, '.agents/notes-coverage.json', JSON.stringify({ noteDirs: ['决策/'] }));
    stageNote(dir, from, body);
    const linked = body + '[同批](<../feature/2026-01-02-有 空格.md#决策> "标题")';
    writeFileSync(join(dir, from), linked);
    stageNote(dir, to, body + 'Independent: 另一项决定');
    assert.equal(run(dir).code, 1, '工作区有链接，暂存正文没有');
    stageNote(dir, from, linked);
    writeFileSync(join(dir, from), body);
    writeFileSync(join(dir, to), '# 目标已改为非笔记');
    assert.equal(run(dir).code, 0, '两个暂存版本有效，工作区修改不能误拒');
    const base = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '-m', 'linked notes');
    const linkedHead = git('rev-parse', 'HEAD').trim();
    stageNote(dir, from, body);
    git('commit', '-q', '-m', 'remove relation');
    assert.equal(run(dir, ['--range', `${base}..${linkedHead}`]).code, 0, '历史区间只看右端');
    writeFileSync(join(dir, from), linked);
    assert.equal(run(dir, ['--range', `${base}..HEAD`]).code, 1, '工作区链接不能替代区间内的声明');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: Independent 声明带理由 → 通过', () => {
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\n'
      + 'Independent: 讲的是构建缓存，与现有任何决定无关\n');
    assert.equal(run(dir).code, 0, '有非空 Independent 理由就该放行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: Independent 空理由 → 拒绝', () => {
  /* 空理由会让这个出口退化成「一键跳过」，跟直接 --no-verify 没区别。
     要求理由非空，是因为写理由这个动作本身会促使人真去查一遍既有笔记。

     实现上这由正则里的 `\S` 保证（冒号后必须至少有一个非空白字符），
     不靠额外的 trim 判断 —— 那个判断实测是死代码（永远走不到），
     故障注入时它没被执行到，正是「测试在测别的东西」的证据。 */
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\nIndependent:   \n');
    const { code, out } = run(dir);
    assert.equal(code, 1, '空理由必须拒绝');
    /* 断言它走的是「未声明」这条路径，而不是别的失败原因 ——
       否则测试可能在测一个碰巧也返回 1 的其它分支。 */
    assert.match(out, /既没有|Independent/, '拒绝原因必须是「未声明」，不能是其它失败');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 只有冒号没有内容 → 拒绝', () => {
  /* 与上一条同源，但覆盖 `Independent:` 后面连空格都没有的写法。
     这条容易在正则调整时被漏掉：`\s*` 会吃掉换行，若写成
     `^Independent:\s*(\S.*)$` 之外的形态就可能误匹配到下一行正文。 */
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\nIndependent:\n## Problem\nx\n');
    assert.equal(run(dir).code, 1, '只有冒号必须拒绝');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: proposed / rejected 豁免', () => {
  /* 想法阶段与否定阶段还没成为「已落地的决定」，不该被迫挂靠。
     若强制它们也声明关系，人就倾向于跳过 proposed 直接写 implemented，
     反而破坏了「先提想法」的流程。 */
  const dir = makeRepo();
  try {
    stageNote(dir, '.agents/notes/proposed/feature/2026-02-01-idea.md',
      '# Agent Note: idea\n\nStatus: proposed\n');
    assert.equal(run(dir).code, 0, 'proposed 应豁免');

    stageNote(dir, '.agents/notes/rejected/feature/2026-02-02-no.md',
      '# Agent Note: no\n\nStatus: rejected — 不划算\n');
    assert.equal(run(dir).code, 0, 'rejected 应豁免');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 修改既有笔记不触发检查', () => {
  /* 修改既有笔记本来就有归属，不该再要求它声明关系 ——
     否则每次改一行事实都要重走一遍 supersession 流程。 */
  const dir = makeRepo();
  try {
    const old = join(dir, '.agents', 'notes', 'implemented', 'process', '2026-01-01-old.md');
    writeFileSync(old, '# Agent Note: old\n\nStatus: implemented\n\n## Problem\n改写过的正文\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    assert.equal(run(dir).code, 0, '修改既有笔记不该被要求声明关系');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 区间模式按新增文件判定', () => {
  const dir = makeRepo();
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    const base = git('rev-parse', 'HEAD').trim();
    stageNote(dir, '.agents/notes/implemented/process/2026-02-01-new.md',
      '# Agent Note: new\n\nStatus: implemented\n\n## Problem\nx\n');
    git('commit', '-q', '--no-verify', '-m', 'add note without relation');

    const { code } = run(dir, ['--range', `${base}..HEAD`]);
    assert.equal(code, 1, '区间里新增的笔记同样必须声明关系');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supersession: 无法判定时必须退出码 2', () => {
  const r = spawnSync(NODE, [SCRIPT, '--range', 'deadbeefdeadbeef..HEAD'], {
    cwd: PACKAGE_ROOT, encoding: 'utf8', windowsHide: true
  });
  assert.equal(r.status, 2, `无法判定时必须 exit 2，实际 ${r.status}`);
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  assert.match(out, /无效|无法/, '必须说明「这不是已合规」');
});
