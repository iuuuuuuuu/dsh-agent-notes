# Agent Note: 项目同步按补丁后的文件比较，保留无法确认来源的差异

Status: implemented

## Problem

刚用配套脚本配置的仓库，运行 `sync-skill` 就会提示格式门禁有差异。前者为行内代码打过补丁，后者却逐字对比上游原文；确认同步反而会撤销修复。递归复制还会带上只属于插件的版本标记，把项目自行修改的脚本、看板、模板和技能正文当作旧版覆盖。

## Decision

`lib/skill-plan.js` 为配置脚本和会话命令生成同一份目标清单。两者都只写缺失文件或能逐字认出是当前上游原文的文件，已与目标相同的文件不重写。目标脚本使用[行内代码补丁](2026-10-24-format-gate-masks-inline-code-as-comment.md)后的字节；锚点失效时整份计划报错，不分发半个补丁。`.synced-version` 不属于项目清单，已有的也不删除。

这部分取代[配套工具](../process/2026-10-24-configure-notes-gate-for-other-repos.md)独自选址和判断覆盖的做法。完整技能优先，兼容新旧名、Claude 目录和 `notes-scripts` 旁挂资源。会话命令只同步已有副本，配置脚本才可新装。包自身的 `skills/agent-notes` 只用于[接入识别](2026-11-19-board-detects-existing-notes.md)，不是项目写入目标。

来源不明的差异单列为 `protected`，不进入 `written`；确认同步不是强制覆盖。配套脚本的 `--force-vendored` 仍只授权脚本，不顺带替换正文或模板。项目专有文件保留，不计入落后。

## Alternatives considered

- 只在检测时忽略格式门禁：改动最小，能立即消除误报；但真正未打补丁的旧脚本也会被忽略，另一个入口仍可能覆盖本地分叉。
- 用插件版本号判断整批是否可覆盖：一次读取即可，不必逐文件比对。但版本号不能证明某个文件未经修改，也不能说明目标仓库有没有打过补丁。

## Consequences

两条入口可交替执行，已修复的项目格式门禁不会被再次同步撤销。代价是没有历史快照时，来自另一版上游的文件与本地分叉无法可靠区分，需要人工合并；命令不自动迁移并存的其他布局。

`node --test tools/project-skill.test.mjs tools/configure-notes-gate.test.mjs` 在隔离仓库覆盖配置后零差异、格式门禁实际运行、重复应用、分叉保留、标记排除、目录链接和补丁失效拒写。
