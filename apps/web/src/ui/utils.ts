import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/**
 * 组合并合并 Tailwind CSS 类名
 *
 * @param inputs 类名输入数组或条件对象
 * @returns 合并后的类名字符串
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/** 按滚动时的系统偏好降级显式平滑滚动，供视口跳转和定位使用。 */
export function resolveScrollBehavior(behavior: ScrollBehavior): ScrollBehavior {
  return behavior === 'smooth' && globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? 'auto'
    : behavior
}
