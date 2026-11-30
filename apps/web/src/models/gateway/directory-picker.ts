import type { ListSystemDirectoriesInput } from '@keiko/protocol/gateway'

/** 工具栏与项目表单共享的目录选择请求。 */
export interface DirectoryPickerProps {
  title: string
  initialPath?: string | null
  context?: Omit<ListSystemDirectoriesInput, 'path'>
  onSelect: (path: string) => void | Promise<void>
  onClose: () => void
}
