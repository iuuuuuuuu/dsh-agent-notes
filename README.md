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

新装插件可能立即启用。默认在加载时联网检查内置技能，有差异时可写入 `skills/agent-notes/`。
**本地目录以 `link:` 链接，更新会直接改动源码目录**。如需从首次加载起禁用自动更新，请在添加前设置以下覆盖。

### 可选：关闭内置技能自动更新

本插件未提供 `Config` 配置表单。先备份当前 profile 的 `cordis.patch.yml`（在 DSH 启动的 shell 中用
`DSH_PROFILE_DIR` 定位），按插件行 `id` 覆盖，不用 `insert`，也不改插件包里的同名文件。
下例是列表中的一个条目。若原列表为空，用它替换 `[]`；否则保留其他条目：

```yaml
- id: agent-notes
  config:
    autoUpdate: false
```

若已有该行的覆盖，修改原条目；`config` 整体替换，不深合并，须列出要保留的所有键。
组合包尚未启用时，DSH 可能警告找不到该行。启用后再验证；`DSH_HOME` 下的覆盖和 `--patch` 优先级更高。

### 添加并验证

**本地目录**：添加前，在插件仓库根目录（不是目标项目或 profile）用 Node.js ≥ 22.19 和 npm 运行：

```sh
npm ci --omit=dev
```

开发或测试请改用 `npm ci`，两者都会重建 `node_modules`。DSH 直接使用链接目录自己的依赖。
在「插件 → 添加插件」中选择该目录，或跳过本地准备，改用 **GitHub 来源**：

```
github:iuuuuuuuu/dsh-agent-notes
```

1. 确认组合包 `@iuuuuuuuu/agent-notes` 和插件行 `agent-notes` 已启用。支持热重载时等配置生效；
   无热重载或宿主提示需要重启时，重启该宿主。
2. 在有未归档笔记的本地项目新建会话，执行 `/agent-notes status` 核对笔记根。
   若已禁用自动更新，应显示「内置技能自动更新：关」，或用 `agent_notes_status` 核对 `autoUpdate: false`。
3. **状态正常不代表查询依赖齐全。** 在启用笔记的会话中，让智能体调用 `agent_notes_search` 查已知笔记。
   例如在本插件的源码仓库传 `{"query":"note-knowledge"}`，应返回 `ok: true` 且 `items` 含 `2026-12-31-note-knowledge.md`。
   再用该条 `id` 调用 `agent_notes_read`，指定 `section: "decision"`，应读到决策正文。

## 用起来

```
/agent-notes                 查看开关与笔记树状态
/agent-notes on              开启本会话的决策笔记（持久化，重载后保持）
/agent-notes on --global     改全局默认（影响所有未单独覆盖的会话）
/agent-notes reset           清除本会话覆盖，回到全局默认
/agent-notes init            在当前仓库建出 .agents/notes 骨架
/agent-notes gate            跑真门禁（也可 gate tree / gate format / gate archived）
/agent-notes check-update    联网检查内置技能，报告差异但不写入
```

### 会话开关

默认 `mode: auto`：当前项目已有独立笔记或配套技能时注入简版规范，其他会话只给一句引导。
`always` 始终启用，`off` 不注入。未指定模式时，旧 `enabled: true/false` 分别对应始终启用和关闭。
会话 `on/off` 优先于全局设置，再看插件配置。`reset` 恢复跟随全局，`reset --global` 恢复插件配置。
命令写入失败不会改变会话开关。全局状态显示当前落盘值，不逐条回放并发命令。
用 `/agent-notes help` 查看命令；无需输入区按钮。

```
/agent-notes off --global
/agent-notes on --global
```

### 看板跟随仓库

项目有配套技能，或同一仓库的工作树中有笔记时，「笔记」tab 自动出现。仅有空目录不算。
看板独立于规范开关。宿主页可见时检测首篇，隐藏时停止探测；请求超时会重试。

### 笔记看板：来源与刷新

对话区和侧栏都复用内置看板。搜索、筛选或点击正文链接可打开原笔记。
普通行内链接支持查询串、文件名中的单层成对括号和百分号编码。文件名含空格时，建议把空格写成 `%20`，不用尖括号包住路径。
`.zh.md` 译文不单独列出，链接指向主篇。重置清单会清除全局搜索词，保留避坑智库内的筛选。
同路径优先当前工作树，抽屉区分同内容副本与不同版本，并列出来源。只有当前工作树的
默认根提供代码注释复制。空项目不会恢复浏览器记住的其他目录或载入样例。

看板可见时约每 4 秒校对一次内容指纹，未变化只回确认；变化才传整份展示数据。
切回时立即检查，失败保留原画面并提示重试。内存索引可随时重建，Markdown 文件仍是唯一依据。
服务端只在会话尚未加载时接受前端的绝对工作目录；远程或已失效工作树不回退旧目录。

### 检索、关联和维护

常驻技能 `agent-notes` 按需加载；`agent_notes_gate` 跑真门禁，`agent_notes_status` 查状态。
本地项目在自动识别生效或显式开启后提供五个只读工具：

- `agent_notes_search` 按空格分词（`query`），可按 `lifecycle`、`cls` 筛选。默认不查归档。
- `agent_notes_read` 按检索结果的 `id` 读全文，可用 `section` 指定小节（如 `decision`）。每页只加载该篇，保留小节首行缩进。
- `agent_notes_related` 按仓库相对路径 `files` 找历史决策，完整路径比主题词优先。
- `agent_notes_assess` 接收 `query` 和 `files`，建议新建、更新、引用或免写，列前三条证据。并行时子任务交回依据，主控统一判断归属。
- `agent_notes_health` 列出疑似重复、已满 90 天的提案、缺失源码、空模板、替代和冲突线索，仅供人工核对。

列表和正文可传 `offset`、`limit`，分别按条、字符分页。关联和评估省略 `files` 时读取 Git 暂存、
未暂存和未跟踪路径；非 Git 项目或超过 128 个文件时请显式分批传入。不会自动落笔、归档或改动门禁。

正文可并列引用 `src/入口.ts` 和 `lib/core.ts`。文件名含空格或分界不清时，请用行内代码或 Markdown 链接。

成功读取项目源码后，插件只为明确的路径引用提供历史线索，优先否决、替代和兼容性决定。
每个活跃会话最多三条，只通过宿主收件箱传标识和标题，不发送源码或笔记正文。
用 `reminders: false` 关闭提醒；`injectPolicy: false` 禁止规范和提醒；`registerTools: false` 禁止工具。

### 工具作用于哪个仓库

工具和命令使用当前会话的工作目录，再向上找到最近的 Git 仓库根。
校验和计数针对当前工作树，看板可合并其他工作树；同目录互引按完整笔记路径识别。
`agent_notes_gate` 可显式传入 `cwd`。没有可信工作目录时不会使用宿主进程目录，
远程会话不在本机执行。

`notesRoot` 优先于环境变量 `AGENT_NOTE_ROOT`。相对目录从项目根算，非 Git 项目从选定目录算。
指定后看板只读这一个目录。旧位置的笔记不会自动迁移；跨项目共用目录请写绝对路径。
独立项目请同步更新 `tools/verify-notes.mjs`。即使通过 `DSH_AGENT_NOTES_LIB` 加载旧库，新入口也会先按项目根解析相对目录。

### 目标仓库不必是 Node 项目

笔记是 Markdown，目标仓库不必用 Node.js。插件门禁由宿主运行时（`process.execPath`）执行，
不在目标项目装依赖，也不从 `PATH` 查找 Node。上面的依赖准备只针对本地链接的**插件目录**。
在目标仓库自己的 CI 里直接运行 `scripts/*.ts` 仍需 Node。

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
`--range` 下，覆盖按每次提交当时的源码、配置和 `Note-Ref` 检查，不能用后来的笔记补早期缺项。
配置 `noteDirs` 可指定多个笔记目录；覆盖检查若显式传 `--config`，以指定文件为准。
默认根下的目录说明、规定位置的指引和 `.zh.md` 译文都不能作为同批决策或 `Note-Ref` 的目标。
关联检查按同一快照的主篇核对译文链接。目录门禁检查链接写明的文件：去掉查询串和锚点，路径解码一次；指向译文时须有译文。
普通项目文档、自引用不等于另一篇决策；确实独立才写 `Independent: <原因>`。
其他项目应在自己的 CI 配置这些检查，不要把仅校验已有文件的上游脚本当作非空检查。

## 上游合并

内置内容来自上游固定 commit，可主动核对与合并：

```sh
npm run sync:latest                     # 与上游默认分支逐文件比对，判断是否落后
node tools/sync-upstream.mjs --auto     # 解析上游 HEAD 并更新当前副本（隐含 --yes）
node tools/sync-upstream.mjs --check    # 只比对固定提交，零写入
node tools/sync-upstream.mjs            # 展示差异；内容一致时也可能更新清单
node tools/sync-upstream.mjs --yes      # 真的覆盖内置副本并记录清单
node tools/sync-upstream.mjs --ref <branch|commit>   # 换 ref
```

### 两条检查的区别（重要）

| 命令 | 回答的问题 | 会变红吗 |
|---|---|---|
| `--check` | 本地副本是否与固定提交中的受管文件一致 | 文件缺失或内容不符会失败；不检查上游后续提交 |
| `--latest` | 上游默认分支的已登记文件是否仍匹配本地清单摘要 | 已登记文件变更或缺失会失败；不发现新路径 |

两者都要联网。`verify.yml` 在推送到 `main`、PR、每日定时和手动触发时运行 `sync:latest`。
它逐个获取清单中的文件，避免依赖可能滞后的 jsDelivr 分支目录缓存。
`--latest` 退出码：`0` 一致，`1` 有差异，`2` 无法核对。非零均判失败。

合并后必须重跑：

```sh
node --test tools/*.test.mjs && node tools/fault-injection.mjs
```

### 项目内副本：只提示，不擅自改（`/agent-notes sync-skill`）

`/agent-notes sync-skill` 预览项目配套，确认后才用 `--yes` 写入。项目副本由项目维护，
不会随内置技能更新；两种配套入口保留执行期修正，跳过未知本地修改、额外文件及插件版本标记。
遇到冲突需核对差异并手动合并，不能仅凭文件不同就判为旧版。
同一上游原文生成的完整上一版格式脚本可以升级。命令写入后，同一工作树内已启用完整规范的会话会刷新副本提示。

项目同步、安装配套和维护者合并上游均先备齐整批内容，再逐项写入。合并时正文、摘要清单和来源记录同批处理。
新增文件要求文件系统支持硬链接。写入失败会尝试恢复；
若恢复也失败，先按提示核对备份和现场再重试。各文件逐项生效，不保证断电恢复。

#### 核对项目实际使用的脚本

```sh
node tools/configure-notes-gate.mjs --root <项目目录> --dry-run
```

配套工具沿用项目现有布局，包括旧式 `.agents/notes-scripts/`。直接运行项目脚本的仓库需同步配套，使用独立门禁库的也要更新该库，再运行项目自己的 CI 验证。
显式加 `--with-tools` 要求分发覆盖和关联两份脚本。安装包内缺任一份时退出 2，不更改目标项目。

### 内置技能的后台更新

插件加载时默认异步检查，关闭方式见「安装」。`/agent-notes off` 不控制更新。
`/agent-notes status` 显示开关和本次加载以来的最近结果；即使已关闭自动更新，显式执行
`/agent-notes check-update` 仍会联网核验，但不改任何副本。

只用本仓 `main` 发现版本；用同一发布标签的版本、清单和摘要核对本地文件。
自动更新和 `check-update` 还会检查发布脚本与本机补丁是否兼容。若提示「补丁未命中」，
旧文件和版本标记不变，请升级插件后重试。
标签未就绪、版本回退、下载或校验失败均不安装。有差异才下载整批，验证后只写变化项，
最后更新标记并通知宿主刷新技能。写失败逆序恢复；若恢复失败，检查技能目录旁
`.an-skill-update-*` 内保留的备份。这不是跨文件原子切换，也不保证断电恢复。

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

插件包更新靠版本号识别，内置技能即使版本相同也会核对文件摘要。
`node tools/bump-version.mjs [patch|minor|major]` 只更新包和锁文件中的版本号；正式发版前仍须核对日期与日志。
`Unreleased` 如有则唯一置顶且不带日期。第一段已发布版本必须和包及锁文件一致。

### 上游同步须经评审

`.github/workflows/upstream-sync.yml` 只有仓库读取权限，仅在 `main` 上生成候选（每日定时或手动触发）。
它用 `git ls-remote` 确定上游提交，并检查本地副本与清单。无变化时不生成候选；
有变化且门禁通过后，维护者可下载 `upstream-sync-candidate` 工件：

1. 按 `REVIEW.md` 从指定的 `main` 基线创建工作分支；基线已变则重新生成候选。
2. 审查并只应用 `sync.patch`（含 `Unreleased` 记录）。保留 `COMMIT_EDITMSG` 中的 `Note-Ref`，
   获准后推送工作分支并发起 PR，待评审和 `verify` 通过后合并。
3. `release-preview.patch` 只是基于同步补丁的升版预览增量，**不进该 PR**。发版须另行授权。

工作流不会自动推送、开 PR、合入、打标签或发布。插件启动时核验的是发布标签中的技能，不是候选补丁。
同一固定提交少列了已登记的文件时，检查失败。上游确有删除或改名时，请先人工核对、处置本地旧文件，再同步到新提交。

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
npm run verify                 # 包自检：清单 / patch / 零 @deepseek-ai 依赖 / 双语文档与徽标 / vendored 哈希
npm run sync:check             # 联网核对固定提交，不检查上游新提交
npm run evidence               # 隔离会话下的真实 DSH 服务：含原生工具调用和程序调用
npm run check                  # 项目门禁，不含实机证据，无需 DSH（提交后跑）
npm run check:full             # check + evidence（Node 24、DSH 宿主服务）
npm run hooks:install          # 装 commit-msg 钩子：每个 clone 跑一次，此后漏写笔记会被当场拦下
npm run archive:note -- <路径> # 归档并封印（哈希由脚本算，勿手改 manifest）
npm run doc:budget             # 文档字数预算（超了会红，提示压缩而非扩预算）
```

`fault-injection` 会为每条门禁注入它该拦的故障（非法分类、坏文件名、缺备选方案、`implemented` 残留提案标题、篡改/删除已封印归档……），断言必须非零退出；再清掉故障断言回到零。**任何一条对故障无反应，该脚本自身非零退出**——它自己也引入了一条必然失败的断言验证过会红。

其中 `hooks:install` 值得单独说一句：它把「该写笔记而没写」这道检查挂到本地 `commit-msg` 上，当场给出反馈。但钩子能被 `git commit --no-verify` 绕过，**CI 那一道才是权威的**——两道都要在。

> `npm run evidence` 使用 Node 24，要求完整的 DSH 原生工具调用和程序调用服务。
> CI 保留 Node 22 主验证，另在 Node 24 上分别为 `latest`、`alpha` 隔离安装所需宿主服务并验收。
> 若自动探测不到安装，设置 `DSH_DIST` 指向 Node 可读取的服务依赖目录或 DSH CLI 入口，例如：
>
> ```sh
> DSH_DIST=/path/to/dsh/lib/bin.js npm run evidence
> ```
>
> 未找到 DSH 时，`evidence` 退出码为 `2`；集成测试的替代实现不算实机证据。

## 设计约束（为什么零 `@deepseek-ai` 依赖）

插件不引入 `@deepseek-ai/*`，不假定当前 profile 能解析宿主内部包。
宿主 API 按能力使用，缺失的可选服务不启用；工具用普通 `ToolDefinition` 对象注册。

`mdast-util-from-markdown` 是插件的**运行时依赖**，
校验工具和按需加载的笔记查询用它解析 Markdown。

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
| `lib/sessions.js`、`lib/query-tools.js` | 自动模式、会话工具和生命周期 |
| `lib/knowledge.js`、`lib/health.js`、`lib/reminders.js` | 历史检索、只读诊断与提醒 |
| `skills/agent-notes/` | vendored 上游内容（SKILL.md、references、templates、scripts、assets） |
| `tools/` | 上游合并、自检、故障注入、测试（校验脚本在此） |

## 已知限制

- **看板模板引 Google Fonts 外链**，离线环境下会退化到系统字体；功能不受影响。
- 固定提交可在目录或正文请求中断时从另一来源核对同一提交。检查依赖网络，不能用本地清单代替远端；分支不换源。
- DSH 处于 developer preview，宿主 API 若变更需跟随。
- 仅在宿主通知永久删除时清理会话覆盖。归档、关闭会话或漏收通知不会清理。
- 宿主仓库的 CI 接入需自行配置；插件不代为修改仓库。

## 许可

MIT，全文见 [LICENSE](LICENSE)。

本插件分发的 `skills/agent-notes/` 下 21 个文件是上游
`czm15053/write-notes-like-deepseek` 的 vendored 副本，版权归其作者 ——
来源、固定 commit、许可证与文件数逐项列在 [第三方归属声明](THIRD_PARTY_NOTICES.md)。

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
