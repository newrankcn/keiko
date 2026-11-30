/** 用户可见的发布分类；已知问题可随预发布说明交付，不作为已修复事项。 */
export const KEIKO_RELEASE_CHANGE_KINDS = ['added', 'changed', 'fixed', 'breaking', 'known_issue'] as const
export type KeikoReleaseChangeKind = typeof KEIKO_RELEASE_CHANGE_KINDS[number]

/** 从标签分类列表生成的展示条目；ID 只在本次说明内去重，不控制代码交付范围。 */
export interface KeikoReleaseChange {
  id: string
  kind: KeikoReleaseChangeKind
  text: string
}

/** 与 npm 主包一起冻结的发布说明；基线是编辑比较口径，不承诺包含跨版本累计变化。 */
export interface KeikoRelease {
  schemaVersion: 1
  version: string
  channel: string
  /** 标签可选填写的比较基线；null 表示未指定，不能解释为首次发布。 */
  baseVersion: string | null
  summary: string
  changes: KeikoReleaseChange[]
}

/**
 * 解析 registry 的发布说明，仅将缺省 baseVersion 还原为 null，不修改输入；其他格式错误返回 undefined。
 * 版本、通道及基线顺序仍由调用方核对；内部契约继续要求显式基线字段。
 */
export function parseRegistryKeikoRelease(value: unknown): KeikoRelease | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const release = Object.hasOwn(value, 'baseVersion') ? value : { ...value, baseVersion: null }
  return isKeikoRelease(release) ? release : undefined
}

/** 校验远端或浏览器缓存的说明，限制纯文本、数量和总体积；SemVer 顺序由调用方核对。 */
export function isKeikoRelease(value: unknown): value is KeikoRelease {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const release = value as Partial<KeikoRelease>
  if (release.schemaVersion !== 1 || !validText(release.version, 256) || !validText(release.channel, 128) ||
      (release.baseVersion !== null && !validText(release.baseVersion, 256)) || !validText(release.summary, 1000) ||
      !Array.isArray(release.changes) || !release.changes.length || release.changes.length > 100) return false
  const ids = new Set<string>()
  let size = release.summary.length
  for (const change of release.changes) {
    if (!isKeikoReleaseChange(change) || ids.has(change.id)) return false
    ids.add(change.id)
    size += change.id.length + change.text.length
  }
  return size <= 32_768
}

/** 单条变更仅允许稳定标识、已知分类与非空文案；页面按文本渲染，不执行 HTML。 */
export function isKeikoReleaseChange(value: unknown): value is KeikoReleaseChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const change = value as Partial<KeikoReleaseChange>
  return typeof change.id === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(change.id) &&
    KEIKO_RELEASE_CHANGE_KINDS.includes(change.kind as KeikoReleaseChangeKind) && validText(change.text, 1000)
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
}
