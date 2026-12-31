/**
 * 会话级规范文本（L3 注入）。
 *
 * 只在会话作用域挂载短规范或首次引导；其余方法和模板留给按需技能。
 *
 * 内容取自已核实的上游判定标准（DSH 的非平凡清单），并加了本插件的落地路径，
 * 让模型知道「写在哪、用什么校验」而不是只知道「要写文档」。
 */

/** 注入的规范段落。 */
const GUIDE = '仅当项目需要记录非平凡决策时加载 agent-notes 技能，先查旧笔记；日常问答和纯格式化不写。';

function policy({ registerTools, registerCommands, autoUpdate }) {
  return [
    '行为、架构、契约、流程、测试策略、存储/网络/配置等非平凡决策先查旧篇，加载 agent-notes。新决定必写，理由翻转另建互链，事实原篇更新；同决策后续用 Note-Ref，纯格式化等机械改动不写，按需 Note-Skip。',
    '.agents/notes/ 下 proposed/ 提案，implemented/ 用现在时；归档只读。写利弊，先述真实备选最强理由再否定；与代码同批跑'
      + (registerTools === false ? '笔记门禁。' : ' agent_notes_gate。'),
    '.agents/skills/agent-notes/ 是项目仓库自己的副本，没有 README，别编造。'
      + (registerCommands === false ? '' : '/agent-notes sync-skill 预览，确认后加 --yes。')
      + (autoUpdate === false ? '内置技能已关闭自动更新。' : '默认插件内置那份会自动更新。')
  ].join('\n');
}

/**
 * 返回注入用的规范文本。
 *
 * @param {string} [driftHint] 项目副本落后时的附加提示（由 project-skill.js 生成）。
 *   为空字符串或 undefined 时只返回主规范。
 * @param {string} [versionLabel] 标题行后缀，如 `v0.9.0 · 已更新`（由 version-notice.js 生成）。
 * @param {string} [versionHint] 插件版本变化时的一次性提示（由 version-notice.js 生成）。
 * @param {{ guide?: boolean, worker?: boolean, autoUpdate?: boolean, registerTools?: boolean, registerCommands?: boolean }} [options] 会话与更新策略。
 * @returns {string} 规范段落。
 */
export function buildPolicyText(driftHint, versionLabel, versionHint, options = {}) {
  const title = '# 决策笔记（Agent Notes）' + (versionLabel?.trim() ? ` · ${versionLabel.trim()}` : '');
  const lines = [title, options.guide ? GUIDE : policy(options)];
  if (options.worker) lines.push('子任务把决策依据与候选笔记交主控合并，未明确分工时不要重复落笔。');
  for (const hint of [versionHint, driftHint]) if (hint?.trim()) lines.push('', hint.trim());
  return lines.join('\n');
}

/** 便于测试断言的关键判据。 */
export const POLICY_MARKERS = Object.freeze([
  '非平凡',
  'proposed/',
  'implemented/',
  'agent_notes_gate',
  /* 项目内副本的解释：模型看到 .agents/skills/agent-notes/ 时不该猜它是什么。 */
  '.agents/skills/agent-notes/',
  '项目仓库自己的副本',
  /* 反幻觉：模型曾声称「升级方式写在副本 README 里」，而项目副本并无 README。 */
  '没有 README',
  'sync-skill'
]);
