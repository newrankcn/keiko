import type { ReactNode } from 'react'

/** 会话主区承载时间线、审批和输入；顶栏与底部面板由工作台布局装配。 */
export function ConversationPane({ timeline, composer }: { timeline: ReactNode; composer: ReactNode }) {
  return <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
    {timeline}{composer}
  </main>
}
