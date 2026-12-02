import { KeyRound } from 'lucide-react'
import type { AuthPrincipalView } from '@keiko/protocol/gateway'
import { cn } from '../../ui/utils.js'

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** 高对比度头像背景色表（亮/暗主题均配白色前景文字，首项对齐参考玫红色）。 */
export const USER_AVATAR_TONES = [
  '#E83E6B',
  '#5B67F1',
  '#0F8A5F',
  '#D97706',
  '#0891B2',
  '#7C3AED',
  '#EA580C',
  '#475569',
] as const

const AVATAR_SIZE_CLASSES = {
  xs: { container: 'h-5 w-5 text-[10px]', icon: 'h-3 w-3' },
  sm: { container: 'h-7 w-7 text-[12px]', icon: 'h-3.5 w-3.5' },
  md: { container: 'h-8 w-8 text-[14px]', icon: 'h-4 w-4' },
} as const

/** 提取用户展示名称的首个完整字素簇作为头像字符，兼容中文与复合 Emoji。 */
export function getUserAvatarInitial(nickname: string, username?: string): string {
  const source = nickname.trim() || username?.trim() || ''
  if (!source) return 'K'
  const first = graphemeSegmenter.segment(source)[Symbol.iterator]().next().value
  return first?.segment || 'K'
}

/** 基于稳定标识（userId 或 username）确定性映射头像底色，保证同一账号颜色恒定。 */
export function getUserAvatarTone(seed: string): string {
  const normalized = seed.trim().toLowerCase()
  if (!normalized) return USER_AVATAR_TONES[0]
  let hash = 2166136261
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return USER_AVATAR_TONES[(hash >>> 0) % USER_AVATAR_TONES.length]!
}

/** 计算当前登录主体在侧栏底栏中的双行展示文案（主标题与副标题）。 */
export function getPrincipalDisplayMeta(
  principal: AuthPrincipalView,
  initialized?: boolean,
): { title: string; subtitle: string } {
  if (principal.kind === 'gateway-token') {
    if (initialized === false) {
      return { title: '单机模式', subtitle: 'Gateway Token' }
    }
    return {
      title: 'Gateway Token',
      subtitle: principal.roles[0]?.name ?? '超级凭据',
    }
  }

  const title = principal.nickname.trim() || principal.username
  if (principal.roles.length === 0) {
    return { title, subtitle: `@${principal.username}` }
  }
  if (principal.roles.length === 1) {
    return { title, subtitle: principal.roles[0]!.name }
  }
  return {
    title,
    subtitle: `${principal.roles[0]!.name} +${principal.roles.length - 1}`,
  }
}

/**
 * 统一用户头像徽章：真实用户渲染确定性彩色首字圆形头像，
 * Gateway Token 凭据渲染中性圆形钥匙徽章以清晰区分身份形态。
 */
export function UserAvatar({
  principal,
  size = 'md',
  className,
}: {
  principal: Pick<AuthPrincipalView, 'kind' | 'userId' | 'username' | 'nickname'>
  size?: keyof typeof AVATAR_SIZE_CLASSES
  className?: string
}) {
  const sizeClass = AVATAR_SIZE_CLASSES[size]

  if (principal.kind === 'gateway-token') {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-full bg-secondary text-foreground ring-1 ring-border/80 dark:bg-accent select-none',
          sizeClass.container,
          className,
        )}
      >
        <KeyRound className={sizeClass.icon} />
      </span>
    )
  }

  const initial = getUserAvatarInitial(principal.nickname, principal.username)
  const backgroundColor = getUserAvatarTone(principal.userId || principal.username || principal.nickname)

  return (
    <span
      aria-hidden="true"
      style={{ backgroundColor }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full font-medium leading-none text-white shadow-xs select-none',
        sizeClass.container,
        className,
      )}
    >
      {initial}
    </span>
  )
}
