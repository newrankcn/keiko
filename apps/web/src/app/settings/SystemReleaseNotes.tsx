import type { KeikoRelease, KeikoReleaseChangeKind } from '@keiko/protocol/gateway'

const sections: { kind: KeikoReleaseChangeKind; label: string }[] = [
  { kind: 'breaking', label: '重要变更' }, { kind: 'added', label: '新增功能' },
  { kind: 'changed', label: '改进' }, { kind: 'fixed', label: '问题修复' },
  { kind: 'known_issue', label: '已知问题' },
]

/** 展示目标发布自己的比较口径与分类纯文本；不把预发布增量误称为当前用户的累计变化。 */
export function SystemReleaseNotes({ release }: { release?: KeikoRelease }) {
  if (!release) return <p className="border-t border-border pt-3 text-[12px] text-muted-foreground">该版本暂未提供更新说明。</p>
  return <section className="space-y-3 border-t border-border pt-3" aria-label={`${release.version} 更新内容`}>
    <h3 className="text-[13px] font-medium">更新内容</h3>
    <p className="whitespace-pre-wrap break-words text-[13px]">{release.summary}</p>
    {release.baseVersion && <p className="text-[12px] text-muted-foreground">以下为该版本相对 {release.baseVersion} 的发布说明。</p>}
    {sections.map(({ kind, label }) => {
      const changes = release.changes.filter((change) => change.kind === kind)
      if (!changes.length) return null
      return <div key={kind} className={kind === 'breaking' ? 'rounded-md border border-primary/30 bg-primary/5 p-3' : 'space-y-1'}>
        <h4 className="text-[12px] font-medium">{label}</h4>
        <ul className="list-disc space-y-1 pl-5 text-[12px] leading-5">
          {changes.map((change) => <li key={change.id} className="whitespace-pre-wrap break-words">{change.text}</li>)}
        </ul>
      </div>
    })}
  </section>
}
