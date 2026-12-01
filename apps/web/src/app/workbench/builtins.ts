import type { ClientCordisHost } from '../../runtime/cordis-host.js'
import { AppFrame } from '../../features/layout/AppFrame.js'
import { LeftSidebar } from '../../features/sidebar-left/LeftSidebar.js'
import { PinnedSessionList } from '../../features/sidebar-left/PinnedSessionList.js'
import { RightSidebar } from '../../features/sidebar-right/RightSidebar.js'
import { ProjectTree } from '../../features/project/ProjectTree.js'
import { ProjectManager } from '../../features/project/ProjectManager.js'
import { SaveProjectDialog } from '../../features/project/SaveProjectDialog.js'
import { ConversationList } from '../../features/conversation/ConversationList.js'
import { ConversationPane } from '../../features/conversation/ConversationPane.js'
import { SessionDialogs } from '../../features/conversation/SessionDialogs.js'
import { CreateSessionDialog } from '../../features/conversation/CreateSessionDialog.js'
import { SystemDirectoryPicker } from '../../features/directory-picker/SystemDirectoryPicker.js'
import { SessionPlansDialog } from '../../features/plan/SessionPlansDialog.js'
import { GitBatchCommitDialog } from '../../features/git/GitBatchCommitDialog.js'
import { GitCommitDialog } from '../../features/git/GitCommitDialog.js'
import { GitChangesPanel } from '../../features/git/GitChangesPanel.js'
import { ContextInspector } from '../../features/context-inspector/ContextInspector.js'
import { ExecutionTracePanel } from '../../features/execution-trace/ExecutionTracePanel.js'
import { FileEditorPanel } from '../../features/file-manager/FileEditorPanel.js'
import { FileManagerPanel } from '../../features/file-manager/FileManagerPanel.js'
import { FilePreviewPanel } from '../../features/file-preview/FilePreviewPanel.js'
import { RunFileChangePanel } from '../../features/conversation/RunFileChanges.js'

/** 由应用装配各内置功能的区域与浮层，扩展只能使用 Protocol 公布的槽位。 */
export async function registerWorkbenchBuiltins(host: ClientCordisHost): Promise<void> {
  await Promise.all([
    host.useBuiltin('keiko.layout', (slots) => slots.registerInternal('root', 'app-frame', AppFrame)),
    host.useBuiltin('keiko.sidebar-left', (slots) => slots.registerInternal('sidebar.left', 'navigation', LeftSidebar)),
    host.useBuiltin('keiko.sidebar-right', (slots) => slots.registerInternal('sidebar.right', 'details', RightSidebar)),
    host.useBuiltin('keiko.directory-picker', (slots) => slots.registerInternal('overlay', 'directory', SystemDirectoryPicker)),
    host.useBuiltin('keiko.git', (slots) => {
      const releaseTab = slots.registerInternal('sidebar.right.tab', 'git', GitChangesPanel)
      const releaseDialog = slots.registerInternal('overlay', 'git-commit', GitCommitDialog)
      const releaseBatchDialog = slots.registerInternal('overlay', 'git-batch-commit', GitBatchCommitDialog)
      return () => { releaseBatchDialog(); releaseDialog(); releaseTab() }
    }),
    host.useBuiltin('keiko.context-inspector', (slots) => slots.registerInternal('sidebar.right.tab', 'context', ContextInspector)),
    host.useBuiltin('keiko.execution-trace', (slots) => slots.registerInternal('sidebar.right.tab', 'trace', ExecutionTracePanel)),
    host.useBuiltin('keiko.file-manager', (slots) => {
      const releaseManager = slots.registerInternal('sidebar.right.tab', 'file-manager', FileManagerPanel)
      const releaseEditor = slots.registerInternal('sidebar.right.tab', 'file-editor', FileEditorPanel)
      return () => { releaseEditor(); releaseManager() }
    }),
    host.useBuiltin('keiko.file-preview', (slots) => {
      const releasePlan = slots.registerInternal('sidebar.right.tab', 'file', FilePreviewPanel)
      const releaseDiff = slots.registerInternal('sidebar.right.tab', 'diff', RunFileChangePanel)
      return () => { releaseDiff(); releasePlan() }
    }),
    host.useBuiltin('keiko.plan', (slots) => slots.registerInternal('overlay', 'plan', SessionPlansDialog)),
    host.useBuiltin('keiko.project', (slots) => {
      const dispose = [slots.registerInternal('sidebar.left.project', 'project-tree', ProjectTree),
        slots.registerInternal('overlay', 'project', ProjectManager), slots.registerInternal('overlay', 'project-save', SaveProjectDialog)]
      return () => { for (const release of dispose.reverse()) release() }
    }),
    host.useBuiltin('keiko.conversation', (slots) => {
      const dispose = [slots.registerInternal('main', 'conversation', ConversationPane),
        slots.registerInternal('sidebar.left.pinned', 'pinned-session-list', PinnedSessionList),
        slots.registerInternal('sidebar.left.conversation', 'conversation-list', ConversationList),
        slots.registerInternal('overlay', 'session-edit', SessionDialogs), slots.registerInternal('overlay', 'create-session', CreateSessionDialog)]
      return () => { for (const release of dispose.reverse()) release() }
    }),
  ])
}
