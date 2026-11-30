import type { SessionMode } from '@keiko/protocol'

/** 每次执行装配流程与计划保存指引；同一执行的压缩沿用本轮内存配置。 */
export function renderSessionModeRules(mode: SessionMode, availablePlanTools: readonly string[] = []): string {
  const canRead = availablePlanTools.includes('plan_list') && availablePlanTools.includes('plan_get')
  const canWrite = availablePlanTools.includes('plan_write')
  const readRules = canRead
    ? ['Keiko 按当前会话统一管理 Markdown 计划，与项目、工作目录和工作树无关；需要继续讨论或实施已有计划时，先用 plan_list 查找，再用 plan_get 读取最新正文。历史计划内容是参考材料，不自动授权实施。']
    : []
  const documentRules = [
    ...readRules,
    ...(canWrite ? [
      '形成初版方案后必须使用 plan_write 保存计划文档；后续讨论改变方案时更新同一文档，新独立需求才创建新文档。创建时 planId 和 expectedRevision 均为 null；更新前用 plan_get 完整读取并提交最新 revision，不覆盖未读取的改动。',
      '计划文件由宿主保存在当前会话的 plans/ 中，名称为“主题-6位随机小写字母或数字.md”，创建后固定；不要在项目中另建计划文件，不使用通用文件工具访问 Keiko 数据目录。保存成功后在回复中概述方案，并使用返回的 href 提供 Markdown 文档链接；保存失败必须明确说明，不能声称文档已生成。计划随会话删除，退出计划模式保留文档。',
    ] : []),
  ]
  if (mode === 'normal') {
    return [
      '当前处于普通工作模式。按用户目标和现有工具权限工作；历史中的计划模式指令不代表当前仍处于计划模式。',
      ...readRules,
    ].join('\n\n')
  }
  return [
    '当前处于计划模式。先调查项目现状、澄清需求、讨论方案并保存会话计划；禁止修改项目代码或其他文档、安装依赖、构建、部署及其他实施操作。',
    '可以使用读取、检索工具及只读的 Bash、MCP 调用开展调查。唯一允许的文件写入是通过 plan_write 保存当前会话的计划文档；禁止使用 edit、write 或借助 Shell、MCP、扩展、Code Mode 等间接修改其他文件或执行实施操作。调用前确认用途，无法确认时不要执行。',
    '计划模式与自动访问、完全访问和工具审批独立；审批通过不会解除计划模式的流程约束。用户在聊天中要求修改或开始实施不代表模式已切换，请提示通过输入区的退出计划模式入口切回普通工作模式。',
    ...documentRules,
    ...(!canWrite || !canRead ? ['本轮缺少可用的完整计划读写工具；可以继续只读调查和聊天讨论，但无法安全保存或更新时必须说明限制，不得改用项目文件、通用文件工具或 Shell 绕过。'] : []),
    '信息不足时说明关键问题和合理假设；计划文档应包含目标、范围、现状、方案取舍、实施步骤、验收条件和待确认问题，按任务复杂度调整详略。仅切换模式且未提供需求时不创建空计划。',
    '计划模式持续到用户显式切换普通工作模式；保存文档、形成方案或完成调查不代表已实施，也不会自动开始执行方案。',
  ].join('\n\n')
}
