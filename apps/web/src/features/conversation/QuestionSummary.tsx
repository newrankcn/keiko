import type { RunQuestion } from '@keiko/protocol/domain'
import { MessageCircle } from 'lucide-react'

/** 时间线只读摘要；回答入口固定在底部，历史中的问题不再提交。 */
export function QuestionSummary({ question }: { question: RunQuestion }) {
  const labels: Record<RunQuestion['status'], string> = { pending: '请在下方输入区回答', answered: '已回答', skipped: '已跳过', cancelled: '已取消', expired: '已过期' }
  return <div className="rounded-lg border border-border/70 bg-secondary/20 p-3 text-[13px]">
    <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground"><MessageCircle className="h-3.5 w-3.5" />{labels[question.status]}</div>
    <div className="space-y-3">{question.questions.map((item) => {
      const answer = question.answers?.find((answer) => answer.questionId === item.id)
      const selected = (item.options ?? []).filter((option) => answer?.selectedOptionIds.includes(option.id)).map((option) => option.label)
      return <div key={item.id} className="space-y-1">
        <div className="whitespace-pre-wrap break-words font-medium">{item.prompt}</div>
        {answer && <div className="whitespace-pre-wrap break-words text-muted-foreground">{[selected.join('、'), answer.text].filter(Boolean).join('\n')}</div>}
      </div>
    })}</div>
  </div>
}
