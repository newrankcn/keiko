import type { FormEvent } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../../ui/dialog.js'
import { Input } from '../../ui/input.js'
import { Button } from '../../ui/button.js'

/** 将输入目录登记为项目时，保留当前会话的归属。 */
export function SaveProjectDialog({ createProjectDialogOpen, setCreateProjectDialogOpen, handleCreateProject, newProjectName,
  setNewProjectName, newProjectDescription, setNewProjectDescription, effectiveWorkDirectory, isCreatingProject }: {
  createProjectDialogOpen: boolean; setCreateProjectDialogOpen: (value: boolean) => void
  handleCreateProject: (event: FormEvent) => void; newProjectName: string; setNewProjectName: (value: string) => void
  newProjectDescription: string; setNewProjectDescription: (value: string) => void; effectiveWorkDirectory: string | null | undefined
  isCreatingProject: boolean
}) {
  return (
  <Dialog open={createProjectDialogOpen} onOpenChange={setCreateProjectDialogOpen}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>保存为项目</DialogTitle>
        <DialogDescription>
          保存目录后可在该项目中新建会话，当前会话的归属保持不变。
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={handleCreateProject} className="space-y-4">
        <div>
          <label className="text-xs font-medium text-foreground mb-1 block">
            项目名称
          </label>
          <Input
            value={newProjectName}
            onChange={(event) => setNewProjectName(event.target.value)}
            required
          />
        </div>
        <div>
          <label className="text-xs font-medium text-foreground mb-1 block">
            简介（可选）
          </label>
          <Input
            value={newProjectDescription}
            onChange={(event) => setNewProjectDescription(event.target.value)}
            placeholder="项目用途或关注内容"
          />
        </div>
        <div className="font-mono text-[11px] text-muted-foreground break-all">
          {effectiveWorkDirectory ?? '未选择文件夹'}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setCreateProjectDialogOpen(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            disabled={isCreatingProject || !newProjectName.trim()}
          >
            {isCreatingProject ? '保存中...' : '保存项目'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
  )
}
