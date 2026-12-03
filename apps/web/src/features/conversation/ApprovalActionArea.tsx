import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { Approval } from '../../models/types.js'
import type { VaultView } from '@keiko/protocol/domain'
import { parseSecretBindingApprovalSummary, parseVaultWriteApprovalSummary } from '@keiko/protocol/domain'
import { Check, Clock, Loader2, Lock, ShieldAlert, X } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { getVault, resolveApproval } from '../../models/gateway/api.js'
import { usePermission } from '../auth/usePermission.js'
import { Input } from '../../ui/input.js'
import { CodeBlock } from '../../ui/code-block.js'
import { Trace } from '../../ui/trace.js'
import { toast } from 'sonner'

interface ApprovalActionAreaProps {
  approval: Approval
  onResolved: () => void
}

function formatExpires(expiresAt: string) {
  try {
    const date = new Date(expiresAt)
    return `${date.toLocaleTimeString()} 后过期`
  } catch {
    return '即将过期'
  }
}

/** 对齐 Confirmation 的三段式确认卡片外壳，保持警告左强调线与清晰决策区。 */
function ApprovalCard({
  ariaLabel,
  title,
  subtitle,
  expiresAt,
  footnote,
  actions,
  children,
}: {
  ariaLabel: string
  title: string
  subtitle?: ReactNode
  expiresAt?: string
  footnote: string
  actions: ReactNode
  children: ReactNode
}) {
  return (
    <section
      aria-label={ariaLabel}
      className="my-3 overflow-hidden rounded-lg border border-warning/40 border-l-4 border-l-warning bg-warning-muted shadow-xs select-none"
    >
      <header className="flex flex-wrap items-center gap-2.5 border-b border-warning/20 bg-warning/5 px-3.5 py-2.5">
        <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-md bg-warning/15 text-warning">
          <ShieldAlert className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <h4 className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-foreground">
            <span>{title}</span>
            {subtitle}
          </h4>
        </div>
        {expiresAt && (
          <div className="flex shrink-0 items-center gap-1 rounded-full bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning">
            <Clock aria-hidden="true" className="size-3" />
            <span>{formatExpires(expiresAt)}</span>
          </div>
        )}
      </header>

      <div className="space-y-3 px-3.5 py-3">
        {children}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-warning/20 bg-card/55 px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-[11px] leading-relaxed text-muted-foreground">{footnote}</p>
        <div className="flex shrink-0 items-center gap-2">
          {actions}
        </div>
      </footer>
    </section>
  )
}

/**
 * 待处理工具审批操作带（Approval Action Area）
 *
 * 遵循规格第 6.7 节约束：最高优先级操作带，警告弱背景+左强调线，防重复提交锁定，文案明确单次有效。
 */
export function ApprovalActionArea({
  approval,
  onResolved,
}: ApprovalActionAreaProps) {
  const canApprove = usePermission('chat:approve')
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [vault, setVault] = useState<VaultView>()
  const [vaultError, setVaultError] = useState('')
  const [password, setPassword] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [secretReady, setSecretReady] = useState(false)
  const isVaultWrite = ['vault_create', 'vault_update', 'vault_delete'].includes(approval.toolName)
  const hasSecretBindings = approval.argumentsSummary.startsWith('secretBindings:')
  const secretDetails = hasSecretBindings ? parseSecretBindingApprovalSummary(approval.argumentsSummary) : null
  const vaultWriteArguments = isVaultWrite ? parseVaultWriteApprovalSummary(approval.toolName, approval.argumentsSummary) : null
  const incompleteVaultApproval = (hasSecretBindings && !secretDetails) || (isVaultWrite && !vaultWriteArguments)
  const needsVault = isVaultWrite || hasSecretBindings
  const needsSecretValue = approval.toolName === 'vault_create' ||
    (approval.toolName === 'vault_update' && vaultWriteArguments?.rotateSecret === true)
  const collectingSecretValue = needsSecretValue && !secretReady && !incompleteVaultApproval

  useEffect(() => {
    setVault(undefined)
    setVaultError('')
    setPassword('')
    setSecretValue('')
    setSecretReady(false)
    if (!needsVault) return
    const controller = new AbortController()
    getVault(controller.signal).then(setVault).catch((error: Error) => {
      if (!controller.signal.aborted) setVaultError(error.message)
    })
    return () => controller.abort()
  }, [approval.id, needsVault])

  const handleDecision = async (decision: 'approve' | 'reject') => {
    if (submitting) return
    if (decision === 'approve' && incompleteVaultApproval) {
      toast.error('本次保险库审批的参数不完整，请拒绝后让 Agent 重新发起调用')
      return
    }
    if (decision === 'approve' && needsVault) {
      if (!vault?.initialized) { toast.error('请先在设置中初始化保险库'); return }
      if (!vault.unlocked && !password) { toast.error('请输入保险库口令'); return }
      if (needsSecretValue && !secretValue) { toast.error('请输入本次使用的秘密值'); return }
    }
    setSubmitting(true)
    try {
      await resolveApproval(approval.id, decision, decision === 'approve' && needsVault ? {
        ...(!vault?.unlocked && password ? { password } : {}),
        ...(needsSecretValue ? { value: secretValue } : {}),
      } : undefined)
      toast.success(decision === 'approve' ? '已授权执行本次调用' : '已拒绝本次调用')
      onResolved()
    } catch (err) {
      setSecretReady(false)
      toast.error(`审批提交失败: ${(err as Error).message}`)
    } finally {
      setPassword('')
      setSecretValue('')
      setSubmitting(false)
    }
  }

  const handleSecretContinue = () => {
    if (!vault?.initialized) { toast.error('请先在设置中初始化保险库'); return }
    if (!secretValue) { toast.error('请输入本次使用的秘密值'); return }
    setSecretReady(true)
  }

  const toolBadge = (
    <code className="rounded-[4px] border border-border/50 bg-card px-1.5 py-0.5 font-mono text-[11px] font-semibold text-primary">
      {approval.toolName}
    </code>
  )

  if (collectingSecretValue) {
    return (
      <ApprovalCard
        ariaLabel="保险库秘密值输入"
        title="请先填写秘密值"
        expiresAt={approval.expiresAt}
        footnote="秘密值仅随本次审批提交，用于加密保存，不会写入任务消息、审批记录或模型上下文。"
        actions={<>
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => handleDecision('reject')}
            className="h-8 gap-1 border-border text-[12px] text-destructive hover:bg-card hover:text-destructive"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
            拒绝调用
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={submitting || !vault?.initialized || !secretValue}
            onClick={handleSecretContinue}
            className="h-8 gap-1 text-[12px] shadow-xs"
          >
            <Check className="h-3.5 w-3.5" />
            继续
          </Button>
        </>}
      >
        <p className="text-[12px] leading-relaxed text-foreground/90">
          工具 {toolBadge} 需要本次使用的秘密值。填写并继续后，才会显示工具调用审批。
        </p>
        {vaultError && <p className="text-[11px] text-destructive" role="alert">{vaultError}</p>}
        {vault && !vault.initialized && (
          <p className="text-[11px] text-warning">保险库尚未初始化，请先在设置中完成初始化。</p>
        )}
        <label className="block space-y-1 text-[11px] text-muted-foreground">
          {approval.toolName === 'vault_update' ? '新的秘密值' : '秘密值'}
          <Input
            type="password"
            autoComplete="new-password"
            value={secretValue}
            onChange={(event) => setSecretValue(event.target.value)}
            placeholder="输入后进入工具调用审批"
            className="h-8 bg-card text-[12px]"
            autoFocus
          />
        </label>
      </ApprovalCard>
    )
  }

  return (
    <ApprovalCard
      ariaLabel="操作审批请求"
      title="需要授权"
      subtitle={<span className="font-mono text-[11px] font-normal text-muted-foreground">(ID: {approval.id.slice(0, 10)})</span>}
      expiresAt={approval.expiresAt}
      footnote={canApprove
        ? '本次允许仅对上述具体调用有效，不会永久修改工作区策略。'
        : '当前账号缺少工具审批权限（chat:approve），请联系有权限的成员处理。'}
      actions={<>
        <Button
          variant="outline"
          size="sm"
          disabled={!canApprove || submitting}
          onClick={() => handleDecision('reject')}
          className="h-8 gap-1 border-border text-[12px] text-destructive hover:bg-card hover:text-destructive"
        >
          {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
          拒绝
        </Button>

        <Button
          variant="default"
          size="sm"
          disabled={!canApprove || submitting || incompleteVaultApproval || (needsVault && !vault)}
          onClick={() => handleDecision('approve')}
          className="h-8 gap-1 text-[12px] shadow-xs"
        >
          {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          允许本次执行
        </Button>
      </>}
    >
      <div className="text-[12px] leading-relaxed text-foreground/90">
        工具 {toolBadge} 请求在当前工作区执行操作。
      </div>

      {/* 秘密审批完整展示业务参数，引用另行展开，避免绑定列表遮住调用目标。 */}
      {secretDetails ? (
        <div className="space-y-2">
          <CodeBlock title="完整调用参数（秘密值已隐藏）" code={JSON.stringify(secretDetails.arguments, null, 2)} maxHeight="320px" />
          <div className="rounded-[6px] border border-border/70 bg-card/90 px-2 py-1">
            <Trace label={`秘密引用（${secretDetails.bindings.length} 项）`} icon={Lock} contentClassName="px-1 pb-1.5 pt-1">
              <CodeBlock code={JSON.stringify(secretDetails.bindings, null, 2)} maxHeight="240px" />
            </Trace>
          </div>
        </div>
      ) : vaultWriteArguments ? (
        <CodeBlock title="完整调用参数" code={JSON.stringify(vaultWriteArguments, null, 2)} maxHeight="320px" />
      ) : (
        <div className="rounded-[6px] border border-border/70 bg-card/90 p-2.5 font-mono text-[11px] text-foreground whitespace-pre-wrap break-all select-all">
          <div className="mb-1 font-sans text-[10px] text-muted-foreground">
            调用参数摘要:
          </div>
          {approval.argumentsSummary || '(无参数摘要)'}
        </div>
      )}

      {incompleteVaultApproval && (
        <p className="text-[12px] text-destructive" role="alert">
          本次保险库审批的参数不完整，无法核对实际操作。请拒绝后让 Agent 重新发起调用。
        </p>
      )}

      {approval.authorizationRequest.targets?.length ? (
        <div className="text-[11px] text-muted-foreground">
          操作目标：{approval.authorizationRequest.targets.join('、')}
        </div>
      ) : null}

      {needsVault && (vaultError || (vault && (!vault.initialized || !vault.unlocked))) && (
        <div className="space-y-2 rounded-[6px] border border-border/70 bg-card/90 p-3">
          <p className="text-[12px] font-medium text-foreground">保险库状态</p>
          {vaultError && <p className="text-[11px] text-destructive" role="alert">{vaultError}</p>}
          {vault && !vault.initialized && (
            <p className="text-[11px] text-warning">保险库尚未初始化，请先在设置中完成初始化。</p>
          )}
          {vault?.initialized && !vault.unlocked && (
            <>
              <p className="text-[11px] text-muted-foreground">本次批准需要先解锁保险库，口令仅用于本次审批。</p>
              <label className="block space-y-1 text-[11px] text-muted-foreground">
                保险库口令
                <Input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="输入保险库口令"
                  className="h-8 bg-card text-[12px]"
                />
              </label>
            </>
          )}
        </div>
      )}
    </ApprovalCard>
  )
}
