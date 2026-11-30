import type { ComponentProps } from 'react'
import { cn } from './utils.js'

export type AttachmentState = 'idle' | 'uploading' | 'error' | 'done'

interface AttachmentProps extends ComponentProps<'div'> {
  state?: AttachmentState
  orientation?: 'horizontal' | 'vertical'
  size?: 'default' | 'sm'
}

/** 统一附件容器，供输入草稿、待发送队列编辑和历史消息图片共用。 */
export function Attachment({
  state = 'done',
  orientation = 'horizontal',
  size = 'default',
  className,
  ...props
}: AttachmentProps) {
  return (
    <div
      data-slot="attachment"
      data-state={state}
      data-orientation={orientation}
      className={cn(
        'relative min-w-0 max-w-full rounded-lg border transition-colors',
        state === 'error'
          ? 'border-destructive/40 bg-destructive-muted/40'
          : 'border-border bg-card',
        orientation === 'vertical'
          ? 'flex flex-col gap-1.5 p-1.5'
          : cn('inline-flex items-center gap-2', size === 'sm' ? 'px-2 py-1 text-[11px]' : 'px-2.5 py-2 text-[12px]'),
        className,
      )}
      {...props}
    />
  )
}

/** 附件缩略图或图标容器。 */
export function AttachmentMedia({
  variant = 'icon',
  className,
  ...props
}: ComponentProps<'div'> & { variant?: 'icon' | 'image' }) {
  return (
    <div
      data-slot="attachment-media"
      data-variant={variant}
      className={cn(
        'relative shrink-0 overflow-hidden rounded-md',
        variant === 'icon' && 'flex size-6 items-center justify-center bg-muted/70 text-muted-foreground',
        className,
      )}
      {...props}
    />
  )
}

/** 附件正文区域（文件名、状态和错误说明）。 */
export function AttachmentContent({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="attachment-content" className={cn('min-w-0 flex-1 space-y-0.5', className)} {...props} />
}

/** 附件标题，过长文件名自动省略。 */
export function AttachmentTitle({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="attachment-title" className={cn('truncate text-[11px] font-medium text-foreground', className)} {...props} />
}

/** 附件状态或错误描述。 */
export function AttachmentDescription({
  tone = 'muted',
  className,
  ...props
}: ComponentProps<'div'> & { tone?: 'muted' | 'error' }) {
  return (
    <div
      data-slot="attachment-description"
      className={cn(
        'break-words text-[10px] leading-tight',
        tone === 'error' ? 'text-destructive' : 'text-muted-foreground',
        className,
      )}
      {...props}
    />
  )
}

/** 附件操作按钮区。 */
export function AttachmentActions({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="attachment-actions" className={cn('flex shrink-0 items-center gap-1', className)} {...props} />
}

/** 多附件流式换行容器。 */
export function AttachmentGroup({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="attachment-group" className={cn('flex max-w-full flex-wrap gap-2', className)} {...props} />
}
