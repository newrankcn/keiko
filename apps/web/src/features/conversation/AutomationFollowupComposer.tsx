import { useStore } from 'zustand'
import { Button } from '../../ui/button.js'
import { Textarea } from '../../ui/textarea.js'
import { EMPTY_PROMPT_DRAFT, promptDraftStore } from '../../models/conversation/prompt-draft-store.js'
import type { ConversationDraftSubmission } from './useConversationSubmission.js'

/** 独立输出只发送文字。即使会话正在执行，也可以写草稿；发送前后不自动排队。 */
export function AutomationFollowupComposer({ draftKey, disabled, busy, onSubmit }: {
  draftKey: string
  disabled: boolean
  busy: boolean
  onSubmit: (draft: ConversationDraftSubmission) => Promise<boolean>
}) {
  const draft = useStore(promptDraftStore, (state) => state.drafts[draftKey] ?? EMPTY_PROMPT_DRAFT)
  return (
    <form className="mx-auto mb-3 max-w-[780px] space-y-2 px-4" onSubmit={(event) => {
      event.preventDefault()
      if (disabled || busy || !draft.input.trim()) return
      void onSubmit({ input: draft.input, workDirectory: null, attachments: [], references: [],
        onPresented: () => promptDraftStore.getState().completeDraft(draftKey, draft) })
    }}>
      <Textarea aria-label="追问此结果" placeholder="追问此结果…" rows={2} value={draft.input}
        onChange={(event) => {
          const input = event.currentTarget.value
          promptDraftStore.getState().updateDraft(draftKey, () => ({ ...EMPTY_PROMPT_DRAFT, input }))
        }} />
      <div className="flex items-center justify-between gap-3">
        <span role="status" className="text-xs text-muted-foreground">
          {busy ? '会话正在执行，结束后可发送，草稿会保留。' : '仅支持文字；追问不会带入下次自动化执行。'}
        </span>
        <Button type="submit" size="sm" disabled={disabled || busy || !draft.input.trim()}>发送</Button>
      </div>
    </form>
  )
}
