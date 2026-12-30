# dsh-agent-notes

[English](README.en.md) | **中文**

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

把「为什么这样改、放弃了什么」变成仓库里**可机械校验**的决策笔记，装进 DeepSeek Harness。

> 方法提炼自 [czm15053/write-notes-like-deepseek](https://github.com/czm15053/write-notes-like-deepseek)（它又提炼自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 `.agents/notes/` 实践）。
> 本插件把那套方法做成 DSH 原生插件：技能、默认生效、真门禁、上游合并。

## 它解决什么

代码能表达「系统现在怎么跑」，表达不了「**为什么必须这样跑、以及放弃了什么**」。于是每个新会话都会：
自作聪明地「优化」掉一段当年为避免死锁而刻意写别扭的代码；为赶局部需求打穿全局结构；把三个月前已证明会内存溢出的方案再提一遍。

本插件让规矩**绕不开**：和代码同仓库、同一次改动、机械校验、旧决定封存带封印。

## 安装

在 DSH 的插件管理中添加本地仓库目录，或使用以下 GitHub 来源：

```
github:iuuuuuuuu/dsh-agent-notes
```

确认启用的包名是 `@iuuuuuuuu/agent-notes`。按宿主提示重启后，在会话中执行
`/agent-notes status` 确认注册及目标仓库；无需手改 profile。

## 用起来

```
/agent-notes                 查看开关与笔记树状态
/agent-notes on              开启本会话的决策笔记（持久化，重载后保持）
/agent-notes on --global     改全局默认（影响所有未单独覆盖的会话）
/agent-notes reset           清除本会话覆盖，回到全局默认
/agent-notes init            在当前仓库建出 .agents/notes 骨架
/agent-notes gate            跑真门禁（也可 gate tree / gate format / gate archived）
```

### 会话开关

默认提供技能与规范，无输入区按钮。用 `/agent-notes off` 关闭当前会话的规范；
单独设置优先于全局，`reset` 恢复跟随。

```
/agent-notes off --global
/agent-notes on --global
```

### 看板跟随仓库

**「笔记」tab 自动出现**：项目装了对应技能，或看板能找到至少一篇独立决策笔记。
空的 `.agents/notes` 不算；会话中写入首篇后，无需重载即可显示。

> 设计说明：插件**不写会话日志**（零 `@deepseek-ai` 依赖，拿不到
> `appendPluginRecord`；退路 `session.append('plugin:…')` 会写出 `ignorable=undefined`
> 的残废记录）。状态一律走「宿主自己写的命令事件」或磁盘事实。

### 笔记看板：对话区多一个「笔记」tab

对话 / 轨迹 旁边会多出一个 **「笔记」** tab，里面就是上游那套成品看板
（架构基线 / 演进时间线 / 避坑智库 / 决策清单四个视图），**不自绘 UI**：

> tab 里用 iframe 加载 vendored 的上游资产
> `skills/agent-notes/assets/agent-notes-board.html`，宿主只负责把**当前会话仓库**的
> 笔记实时注入它预留的 `window.__INLINE_DATA__` 插槽。
>
> 理由：官方看板是 76K 成熟 UI（交叉引用入度、因果链路、多维筛选），自绘只会
> 更丑、越走越远。iframe 让视觉与交互跟随上游更新，本插件只维护数据适配层
> （`lib/board.js` 的 `buildInlineData`）与一处正文渲染补丁：上游 `parseMarkdown`
> 不认 GFM 表格，`lib/board-markdown.js` 只补这一条，其余沿用上游输出。

它读的是**实时磁盘内容**而不是静态快照：宿主注册只读 HTTP 路由
（`/agent-notes/ui`、`/agent-notes/board`、`/agent-notes/note`、`/agent-notes/health`），
每次切到该 tab 现读。

> 不用会话投影的原因：投影的 `view` 必须是**同步纯函数**，读不到文件系统
> （已核对源码 `view: state => wire.view(state)`）。
>
> 安全边界：路由只接受固定路径，只读 `notesRoot` 之下且拒绝任何 `..`；
> 会话解析不出笔记根时返回 **409**，绝不猜一个路径或退回进程目录。

**注入数据必须防住两件事**（都有回归测试）：

1. 笔记正文里出现 `</script>`、`<!--` 这类片段时，会把注入的脚本块从中间截断
   —— 表现为页面空白、计数恒为 0。做法是把 JSON 里每个 `<` 转成 `<`。
2. 用字符串形式调 `String.replace` 时，数据里的 `$&`、`` $` `` 会被当成反向引用
   展开，凭空塞进原 HTML 片段。必须用**函数式** replace。

开启后，模型侧还会自动获得：
- **`agent-notes` 技能** —— 完整方法论、六类判定、模板、归档规矩，按需加载；
- **`agent_notes_gate` 工具** —— 真跑校验脚本并返回**进程退出码**，不是「看起来合规」；
- **`agent_notes_status` 工具** —— 当前开关与笔记树概况；
- **会话级规范段** —— 只在开关打开的会话注入，不污染全局系统提示词。

### 工具作用于哪个仓库

工具和命令使用当前会话的工作目录，再向上找到最近的 Git 仓库根。
校验和计数针对当前工作树，看板可合并其他工作树；同目录互引按完整笔记路径识别。
`agent_notes_gate` 可显式传入 `cwd`。没有可信工作目录时不会使用宿主进程目录，
远程会话不在本机执行。

### 目标仓库不必是 Node 项目

笔记是 Markdown，校验只认目录、文件名、必备小节与封印，不认语言 —— 任意技术栈的仓库都能用。
脚本由插件自己的 `node`（`process.execPath`）执行，**不查 PATH**，目标机器没装 Node 也能验。
边界：仓库内那份 `scripts/*.ts` 是给它自己的 CI 用的，仍需 Node；插件不往你的仓库装依赖。

### 零篇笔记不算通过

门禁只有在**至少验过一篇笔记**时才可能返回绿：

| 情况 | 结果 |
|---|---|
| `.agents/notes` 不存在 | `passed: false`，`reason: NO_NOTES_TREE` |
| 目录存在但一篇笔记都没有 | `passed: false`，`reason: NO_NOTES_YET` |
| 有笔记且全部合规 | `passed: true`，`noteCount` 为实际篇数 |
| 有笔记但有违规 | `passed: false`，`exitCode: 1` + 具体诊断 |

底层的三个脚本在空目录上都 `exit 0` —— **没东西可验不等于验过了**。插件在调用脚本前
先拦一道，返回值里始终带 `noteCount`，让你能分辨这两种情况。

## 笔记长什么样

路径即状态，无总索引：

```
.agents/notes/{lifecycle}/{class}/yyyy-mm-dd-主题.md
```

| lifecycle | 含义 |
|---|---|
| `proposed/` | 未落地的方案稿 |
| `implemented/` | 已落地，随代码同步事实 |
| `rejected/` | 审慎否掉，仅当能防重犯时保留 |
| `archived/` | 已封存，SHA-256 封印，只增不改 |

class 封闭集（六种，不可自造）：`feature`、`bug-fix`、`simplification`、`architecture`、`process`、`testing`。

## 门禁：以退出码为准

```sh
npm run notes:gate
npm run notes:coverage
npm run notes:supersession
```

第一项检查非空笔记树、格式与归档。后两项检查暂存区的变更覆盖和新增笔记关系。
普通项目文档、自引用不等于另一篇决策；确实独立才写 `Independent: <原因>`。
其他项目应在自己的 CI 配置这些检查，不要把仅校验已有文件的上游脚本当作非空检查。

## 上游合并

内置内容来自上游固定 commit，可主动核对与合并：

```sh
npm run sync:latest                     # 与上游默认分支逐文件比对，判断是否落后
node tools/sync-upstream.mjs --auto      # 查上游 HEAD 并合并到它（CI 用，隐含 --yes）
node tools/sync-upstream.mjs --check    # 只比对钉死的那个 ref，零写入
node tools/sync-upstream.mjs            # 展示逐文件 diff 摘要，需要 --yes 才落盘
node tools/sync-upstream.mjs --yes      # 真的覆盖内置副本并记录清单
node tools/sync-upstream.mjs --ref <branch|commit>   # 换 ref
```

### 两条检查的区别（重要）

| 命令 | 回答的问题 | 会变红吗 |
|---|---|---|
| `--check` | 内置副本与**钉住的那个 commit** 是否逐字相同 | **几乎永远绿** —— ref 就是上次同步时的 commit |
| `--latest` | 内置副本与**上游默认分支**是否一致 | 会：落后即退出码 1 |

`--check` 单独用时是一条**恒绿的门禁**：它存在、每次都过、不验证任何东西。
真正该问的是「上游有没有新提交」，那只能拿本地清单去和上游分支逐文件比。
`--latest` 就是干这个的，`.github/workflows/verify.yml` 会在每次 push、
PR 和每日定时任务里跑它。

退出码语义：`0` 一致，`1` 已落后（真红），`2` 无法核对（网络/限流）。
**`2` 也让 job 变红** —— 否则「查不到」会被当成「没问题」。

**为什么默认钉 commit 而不是 `main`**：jsDelivr 对分支名的**清单缓存**实测会滞后——锚 `@main` 会拿到重构前的旧目录结构，导致路径枚举失败。但它的**文件读取**是准的（已验证同一文件逐字相同），所以 `--latest` 走「按本地清单逐个取文件内容比对」，不依赖远端枚举。

**为什么不用 GitHub API 查 HEAD**：实测未认证请求 60 次/小时就 403（rate limit exceeded），CI 里天天跑必然撞墙。

合并后必须重跑：

```sh
node --test tools/*.test.mjs && node tools/fault-injection.mjs
```

### 项目内副本：只提示，不擅自改（`/agent-notes sync-skill`）

`/agent-notes sync-skill` 预览项目配套，确认后才用 `--yes` 写入。项目副本由项目维护，
不会随内置技能更新；两种配套入口保留执行期修正，跳过未知本地修改、额外文件及插件版本标记。
遇到冲突需核对差异并手动合并，不能仅凭文件不同就判为旧版。

#### 核对项目实际使用的脚本

```sh
node tools/configure-notes-gate.mjs --root <项目目录> --dry-run
```

配套工具沿用项目现有布局，包括旧式 `.agents/notes-scripts/`。同步后在该项目运行自己的 CI 入口验证。

### 技能副本会自己更新（异步，不阻塞启动）

`skills/agent-notes` 是 vendored 副本。为了让已安装的插件不必手动同步，插件在
`apply` 时**后台**拉一次本仓库的技能目录（`lib/self-update.js`）：

- **绝不阻塞启动**：`scheduleSkillUpdate()` 是 fire-and-forget，网络再慢也不拖慢
  `apply`。代价是启动那一刻技能可能还是旧的。
- **失败静默**：断网、CDN 不可达、任何文件拉不到 → 整批放弃，**保留现有副本**。
  技能旧一点可以接受，不可用不行。
- **原子写入**：逐文件写 `.tmp` 再 `rename`，中途失败不留半套内容。
- **内容相同不写盘**：避免每次启动都改 mtime、触发无谓的热替换。
- **热替换**：真的写入新内容后调宿主的 `SkillProviderControl.invalidate()`，
  宿主丢弃缓存并通知消费者重新取，模型下次加载即新内容。

为什么从**本仓库**拉而不是原始上游：本仓库跟随原始上游合并，等于多一层人工审核
——原始上游改坏了可以在这里挡掉。来源常量在 `UPDATE_SOURCE`。

关掉它：把 `lib/index.js` 里的 `scheduleSkillUpdate(...)` 调用删掉即可（或按需加配置项）。

### 侧边栏（dsh-better-sidebar）

装了 [dsh-better-sidebar](https://github.com/dhicoc/dsh-better-sidebar) 时，看板也会出现在它的
右侧栏里，**同一套判据**：仓库在用笔记时出现。

接入方式是该插件公开的客户端服务 `ctx.betterSidebar.registerTab(...)`，不是私有 API：

- **可选依赖**：用 `ctx.inject(['betterSidebar'], …)` 等待，绝不写进插件级 `inject` ——
  写进去的话，没装那个插件时本插件会**整个不加载**；
- **状态分开记账**：两个宿主（内置槽位 / 侧边栏）各存各的注册状态。共用一份会让
  「一个就绪、另一个没就绪」互相覆盖，表现为 tab 时有时无；
- **会话字段两种形状都认**：内置槽位给顶层 `sessionId`，better-sidebar 给
  `scope.sessionId`。只认一种的话，另一个宿主里 iframe 会拼出空 session，
  路由回 409，整块空白。

### 版本号

市场、官方插件源、第三方靠**版本号**判断有没有更新 —— 内容变了但版本号不动，
对它们来说等于没更新。所以：

- 自动合并上游后会 `minor` 递增（`0.2.0` → `0.3.0`）并打 `vX.Y.Z` tag；
- 手动发布用 `node tools/bump-version.mjs [patch|minor|major]`；
- 版本号同时是**自更新的快速探针**：插件启动时只读一个 1.8 KB 的
  `package.json` 判断版本变没变，变了才去拉 21 个技能文件。

实测提速：冷启动（拉全部文件）约 2028 ms，热启动（版本未变）约 79 ms，
**25.7 倍**，且热路径不产生任何文件请求。

> 为什么不用 commit SHA 做探针：试过 jsDelivr 的 `resolved` 端点（对本仓库返回
> `version: null`）、jsDelivr 版本列表（新 tag 迟迟不收录）、GitHub API `/tags`
> （未认证 60 次/小时就 403）。三条都不通，只有读 `package.json` 稳。

### 上游会自动合并进来（不再需要手动跑）

`.github/workflows/upstream-sync.yml` 每天定时（也可手动触发）执行：

1. `git ls-remote` 查上游分支的真实 HEAD；
2. 与 `tools/upstream-manifest.json` 记录的 `ref` 比较 —— **相同还不够**，
   还会逐文件校验本地内容与摘要是否一致（ref 只记录上次同步的目标，
   本地文件仍可能被改过）；有出入一样走合并；
3. 逐文件拉取并覆盖，更新清单；
4. **跑完 verify / notes:gate / test / fault-injection 才允许提交**；
5. 用 `github-actions[bot]` 身份提交并 push。

所以完整链路是：

```
原始上游 --(GitHub Action，每日)--> 本仓库 --(插件启动时异步)--> 用户机器
```

两段都不再需要人记得。任何一段失败都会让 job 变红，不会静默跳过。

**为什么用 `git ls-remote` 而不是 GitHub API**：未认证请求 60 次/小时就 403，
定时任务天天跑必撞墙。git 协议没这个限制。

**为什么拿到 commit 而不直接锚分支名**：jsDelivr 对分支名的清单缓存会滞后，
锚 commit 才能拿到该次提交的真实树。

### 副本更新后，模型什么时候看到新规则

`lib/skill.js` 的 `get()` **每次调用都现读磁盘**，没有缓存。所以：

- 自更新写入新内容后会调 `invalidate()`，宿主丢弃缓存的技能目录，
  模型下一次加载技能就是新内容，**不需要重启 DSH**；
- 但技能内容不是每轮都注入的 —— 它按需加载（`SkillDefinition` 语义），
  已加载过的会话可能还持有旧正文。

判据：让模型重新触发一次技能加载即可；要绝对确定就重启宿主。

## 自检与测试

```sh
npm test                       # 行为测试（真跑子进程、真写文件）
npm run gate:fault-injection   # 证明门禁会红，而不是恒绿
npm run verify                 # 包自检：清单 / patch / 零依赖 / 双语文档与徽标 / vendored 与上游哈希
npm run sync:check             # 上游是否已漂移：副本与钉住 ref 是否逐字相同（会真变红）
npm run evidence               # 实机证据：用 DSH 自带的真实 SkillRegistry 验证注册
npm run check                  # 全部纯本地门禁串跑（提交后跑这个）
npm run check:full             # check + evidence（需本机 DSH）
npm run hooks:install          # 装 commit-msg 钩子：每个 clone 跑一次，此后漏写笔记会被当场拦下
npm run archive:note -- <路径> # 归档并封印（哈希由脚本算，勿手改 manifest）
npm run doc:budget             # 文档字数预算（超了会红，提示压缩而非扩预算）
```

`fault-injection` 会为每条门禁注入它该拦的故障（非法分类、坏文件名、缺备选方案、`implemented` 残留提案标题、篡改/删除已封印归档……），断言必须非零退出；再清掉故障断言回到零。**任何一条对故障无反应，该脚本自身非零退出**——它自己也引入了一条必然失败的断言验证过会红。

其中 `hooks:install` 值得单独说一句：它把「该写笔记而没写」这道检查挂到本地 `commit-msg` 上，当场给出反馈。但钩子能被 `git commit --no-verify` 绕过，**CI 那一道才是权威的**——两道都要在。

> `npm run evidence` 与集成测试需要找到 DSH 安装位置。会自动探测 `$DSH_HOME`、`~/.dsh` 及其各 profile 的 `node_modules`；桌面端内置安装等非标准位置请显式指定：
>
> ```sh
> DSH_DIST=/path/to/dsh/lib/bin.js npm run evidence
> ```
>
> 探测不到时 `evidence` **明确失败（退出码 2）**，不假装通过；集成测试则降级为同契约承接器，并在输出里标注实际用的是哪种模式。

## 设计约束（为什么零 `@deepseek-ai` 依赖）

本插件**不 import 任何 `@deepseek-ai/*`**：profile 的 `node_modules` 里 `@deepseek-ai` 只解析到 `cosmokit`/`schemastery`，插件运行时拿不到 DSH 的类型包。因此：

- 宿主 API 全部按**鸭子类型**使用（`ctx.skills` / `ctx.tools` / `ctx.commands` / `ctx.systemPrompt` / `ctx.agents`），缺失时降级关闭而不是崩；
- `lib/` 下只用 node 内建模块（浏览器半边与宿主半边都是）；
- 工具用**裸对象**注册（DSH 接受原始 `ToolDefinition`，MCP 工具就这么进来）。

谁往 `lib/` 里加了 `@deepseek-ai/*` import，`tools/verify-plugin.mjs` 的自检立刻红。唯一运行时依赖 `mdast-util-from-markdown` 只被 `tools/` 下的校验脚本使用，不参与插件运行时。

## 组件

| 文件 | 职责 |
|---|---|
| `lib/index.js` | 组装；会话级规范注入的挂载/卸载 |
| `lib/state.js` | 全局默认 + 会话覆盖双持久化（原子写） |
| `lib/notes.js` | 笔记树探测、真门禁执行、脚手架 |
| `lib/skill.js` | `agent-notes` 技能 provider（剥 frontmatter） |
| `lib/policy.js` | 注入的规范文本 |
| `lib/commands.js` | `/agent-notes` 命令 |
| `lib/tools.js` | `agent_notes_gate` / `agent_notes_status` 工具 |
| `skills/agent-notes/` | vendored 上游内容（SKILL.md、references、templates、scripts、assets） |
| `tools/` | 上游合并、自检、故障注入、测试（校验脚本在此） |

## 已知限制

- **看板模板引 Google Fonts 外链**，离线环境下会退化到系统字体；功能不受影响。
- 上游内容同步依赖 jsDelivr 可访问；不可达时 `sync` 会明确失败而不是静默跳过。
- DSH 处于 developer preview，宿主 API 若变更需跟随。
- 会话开关按**会话 id**持久化；会话被删除后其覆盖项仍留在状态文件中，目前不做 GC。
- 宿主仓库的 CI 接入需自行配置；插件不代为修改仓库。

## 许可

MIT，全文见 [LICENSE](LICENSE)。

本插件分发的 `skills/agent-notes/` 下 21 个文件是上游
`czm15053/write-notes-like-deepseek` 的 vendored 副本，版权归其作者 ——
来源、固定 commit、许可证与文件数逐项列在 [第三方归属声明](THIRD_PARTY_NOTICES.md)。

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
