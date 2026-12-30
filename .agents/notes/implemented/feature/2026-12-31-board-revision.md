# Agent Note: 看板按已展示的完整快照协商刷新与工作树来源

Status: implemented

## Problem

可见看板每四秒重复接收一遍笔记。首屏展示 A，首次轮询若已读到 B，旧逻辑只记下 B 的指纹却继续显示 A，之后再收到 B 也不刷新。另一个遗漏发生在服务端：先截取原文前三行再做指纹，单改 `## Verification` 这样的非展示段落不会触发刷新。多根合并时，用户也不知道眼前的同路径笔记取自哪棵工作树。

## Decision

保留[宿主轮询和上游渲染入口](../bug-fix/2026-10-18-board-live-refresh-on-note-change.md)，用服务端随首屏注入的指纹取代“第一次只记录”。`/ui` 和 `/data` 用同一快照算法：先对[所有字段](../bug-fix/2026-10-23-fingerprint-must-not-keep-a-field-list.md)计算指纹，最后才对轮询响应做[前三行裁剪](2026-10-18-data-endpoint-perf-git-cache.md)。`GET /data?revision=…` 命中时只回 `{revision, unchanged:true}`；缺省或不同就回 `{revision, notes}`，包括删除最后一篇后的空数组。两种响应都为 200、禁止缓存。

客户端仅在成功应用后推进指纹，同时更新内联数据、清单来源和已打开的抽屉。沿用[可见时才轮询](../bug-fix/2026-10-18-poll-only-when-rendered.md)，隐藏或切到后台时停表、取消在途请求，恢复时立即补探。失败保留旧指纹，显示重试状态。已确认远程会话的空根列表与会话未加载的 `undefined` 不同，前者拒绝按客户端目录读取本机文件。

来源按 `sourceRoot` 与首根比较，不从第一篇笔记推断当前工作树。`shadowedBy` 只证明另有同路径版本，不证明正文有差异；清单显示数量，抽屉用纯文本列出选中及未展示的根。

## Alternatives considered

- **首次请求一律重绘**可以不改首屏传输协议，也能补上加载间隙内的写入。但无改动的页面同样会重建列表，打断阅读，且无法省去第一次完整传输。
- **HTTP 304**能直接表达未修改，适合复用浏览器的缓存副本。但页面当前数据来自内联 HTML，不是缓存过的 `/data` 响应；沿用禁止缓存和原 JSON 接口，客户端只需确认自己已展示的指纹，也不改变旧客户端的解析路径。

## Consequences

无变更时避免重复传输整份笔记与重绘，首次请求也能发现修改。代价是服务端仍需检查完整快照；变更时仍发送整组数据，且来源标签依赖上游清单和抽屉的 DOM 结构。若上游改为局部渲染或更换入口，需要复核这些挂载点。

## Verification

`node --test tools/board-status.test.mjs tools/board-responsive.test.mjs` 用临时文件和真实 HTTP 对照首屏、同指纹、旧请求、非展示段落、空集和远程拒绝。`node --test tools/board-frame.test.mjs` 在 Chromium 中验证加载间隙写入、停止和恢复、失败重试及打开抽屉时切换来源。
