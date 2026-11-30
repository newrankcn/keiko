import type { Project } from '@keiko/protocol/domain'

/** 项目工作树选择器由装配根交给需要选择工作目录的界面。 */
export interface ProjectWorktreePickerInput {
  project: Project
  selectedPath?: string | null
  disabled?: boolean
  onSelect: (path: string | null) => void | Promise<void>
}
