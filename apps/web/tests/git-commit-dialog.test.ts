import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { GitChanges } from '@keiko/protocol/gateway'
import { GitBatchCommitDialog } from '../src/features/git/GitBatchCommitDialog.js'
import { GitCommitDialog } from '../src/features/git/GitCommitDialog.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({ gatewayClient: {} }))
// 静态渲染时只替换依赖浏览器 Portal 的容器，保留真实的操作按钮和提示。
vi.mock('../src/ui/dialog.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/dialog.js')>(), DialogContent: 'div',
}))

const changes: GitChanges = {
  repository: 'root', hasHead: true, branch: 'dev', remotes: ['origin'], upstream: 'origin/dev', upstreamRemote: 'origin',
  ahead: 0, behind: 0, hasStagedChanges: false, hasUnstagedChanges: true, hasConflicts: false,
  totalFiles: 1, truncated: false, additions: 1, deletions: 0,
  files: [{ path: 'a.ts', previousPath: null, kind: 'modified', additions: 1, deletions: 0, staged: false, unstaged: true, untracked: false }],
}

function renderDialog(mode: 'single' | 'batch', isRunning: boolean, state = changes) {
  const props = { isRunning, onChanged: vi.fn(), onClose: vi.fn() }
  const dialog = mode === 'single'
    ? createElement(GitCommitDialog, { ...props, location: { agentId: 'main', path: '/demo' }, changes: state })
    : createElement(GitBatchCommitDialog, { ...props, agentId: 'main', access: {},
      repositories: ['web', 'api'].map((label) => ({ path: `/${label}`, label, changes: state })) })
  return renderToStaticMarkup(createElement(TooltipProvider, {}, dialog))
}

describe('Git 提交弹窗的会话任务提醒', () => {
  it.each(['single', 'batch'] as const)('%s：任务执行或输入排队时仅提醒，不禁用生成、提交或推送', (mode) => {
    const html = renderDialog(mode, true)
    expect(html).toContain('role="status"')
    expect(html).toContain('提交或推送前请核对改动')
    expect(html).not.toContain('role="alert"')
    const actions = mode === 'single'
      ? ['aria-label="生成提交信息"', '提交修改', '提交并推送', '>推送</button>']
      : ['aria-label="为 web 生成提交信息"', '一键为已选仓生成提交信息', '批量提交（2）', '批量提交并推送（2）']
    for (const action of actions) expect(html).toContain(action)
    expect(html).not.toContain('disabled=""')
    expect(renderDialog(mode, false)).not.toContain('提交或推送前请核对改动')
  })

  it('任务提醒不覆盖冲突提示，仍然禁止提交', () => {
    const html = renderDialog('single', true, { ...changes, hasConflicts: true })
    expect(html).toContain('提交或推送前请核对改动')
    expect(html).toContain('存在未解决的冲突')
    expect(html).toContain('role="alert"')
    const [, commit, commitAndPush] = html.match(/<button\b[^>]*>/g) ?? []
    expect(commit).toContain('disabled=""')
    expect(commitAndPush).toContain('disabled=""')
  })
})
