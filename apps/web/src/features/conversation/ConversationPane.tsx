import type { ReactNode } from 'react'

/** 会话内容区固定承载顶栏、时间线、审批和输入，不开放替换。 */
export function ConversationPane({ header, timeline, composer }: { header: ReactNode; timeline: ReactNode; composer: ReactNode }) {
  return <main className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
    {header}{timeline}{composer}
  </main>
}
