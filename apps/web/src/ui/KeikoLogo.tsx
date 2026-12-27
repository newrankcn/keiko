import { useId } from 'react'
import { cn } from './utils.js'

/** Keiko 破冰一鳍（Horizon Fin）同源背鳍矢量路径（已按 1.30× 放大并校准光学居中与地平线高度），坐标系 0..1024。 */
export const KEIKO_FIN_PATH =
  'M179 772C242 764 273 720 304 650C348 548 398 426 486 322C551 250 621 216 691 217C713 218 719 237 704 262C660 340 632 437 634 522C637 616 668 710 730 751C749 763 769 769 795 772Z'

/** 单色符号（托盘 / `mark` 变体）使用的光学居中背鳍路径与地平线参数。 */
const KEIKO_MARK_ORIG_FIN_PATH =
  'M268 684C316 678 340 644 364 590C398 512 436 418 504 338C554 282 608 256 662 257C679 258 683 272 672 292C638 352 616 426 618 492C620 564 644 636 692 668C706 677 722 682 742 684Z'

export interface KeikoLogoProps {
  /** 渲染边长（像素），默认 24。 */
  size?: number
  /** `badge` 呈现与桌面端一致的深海曜石黑破冰一鳍圆角底板；`mark` 仅渲染单色背鳍与地平线并继承 `currentColor`。 */
  variant?: 'badge' | 'mark'
  className?: string
}

/**
 * Keiko 品牌图标组件。
 * 与桌面应用图标、系统托盘和浏览器 Favicon 共享同一套破冰一鳍几何，
 * 并通过唯一渐变 ID 保证同页多实例渲染时互不冲突。
 */
export function KeikoLogo({
  size = 24,
  variant = 'badge',
  className,
}: KeikoLogoProps) {
  const uid = useId().replace(/:/g, '')

  if (variant === 'mark') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 1024 1024"
        fill="none"
        aria-hidden="true"
        className={cn('shrink-0', className)}
      >
        <g transform="translate(-314.2 -318.3) scale(1.62)">
          <path d={KEIKO_MARK_ORIG_FIN_PATH} fill="currentColor" />
          <rect x="224" y="672" width="572" height="54" rx="27" fill="currentColor" />
        </g>
      </svg>
    )
  }

  return (
    <span
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[22%] ring-1 ring-inset ring-black/10 dark:ring-white/15',
        className,
      )}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 1024 1024"
        fill="none"
        className="block h-full w-full"
      >
        <defs>
          <radialGradient id={`${uid}-sky`} cx="50%" cy="14%" r="84%">
            <stop offset="0%" stopColor="#222C36" />
            <stop offset="56%" stopColor="#111A21" />
            <stop offset="100%" stopColor="#080B10" />
          </radialGradient>
          <radialGradient id={`${uid}-water`} cx="50%" cy="0%" r="58%">
            <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.42" />
            <stop offset="48%" stopColor="#305366" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#090C11" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={`${uid}-refl`} gradientUnits="userSpaceOnUse" x1="512" y1="772" x2="512" y2="210">
            <stop offset="0%" stopColor="#8FD8F8" stopOpacity="0.46" />
            <stop offset="48%" stopColor="#305366" stopOpacity="0.2" />
            <stop offset="100%" stopColor="#090C11" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${uid}-line`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#7DD3FC" stopOpacity="0" />
            <stop offset="18%" stopColor="#B8D4E3" stopOpacity="0.62" />
            <stop offset="50%" stopColor="#FFFFFF" />
            <stop offset="82%" stopColor="#B8D4E3" stopOpacity="0.62" />
            <stop offset="100%" stopColor="#7DD3FC" stopOpacity="0" />
          </linearGradient>
        </defs>
        <rect width="1024" height="1024" fill={`url(#${uid}-sky)`} />
        <rect y="772" width="1024" height="252" fill="#070A0F" />
        <ellipse cx="512" cy="780" rx="380" ry="165" fill={`url(#${uid}-water)`} />
        <g transform="translate(0 1251) scale(1 -0.62)">
          <path d={KEIKO_FIN_PATH} fill={`url(#${uid}-refl)`} />
        </g>
        <path d={KEIKO_FIN_PATH} fill="#FFFFFF" />
        <rect x="64" y="765" width="896" height="14" rx="7" fill={`url(#${uid}-line)`} />
      </svg>
    </span>
  )
}
