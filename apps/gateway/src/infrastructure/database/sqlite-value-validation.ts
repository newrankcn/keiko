/** 在存储边界核验持久化枚举；拒绝运行时传入的未知值，不依赖 TypeScript 类型断言。 */
export function assertStorageEnum(value: unknown, allowed: readonly string[], field: string): void {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw Object.assign(new Error(`Invalid stored ${field}`), { code: 'STORAGE_CONSISTENCY_ERROR' })
  }
}

/** 写入前生成合法 JSON 文本；undefined、循环引用和 BigInt 等不可序列化值以稳定错误拒绝。 */
export function stringifyStorageJson(value: unknown): string {
  try {
    const serialized = JSON.stringify(value)
    if (typeof serialized === 'string') return serialized
  } catch (cause) {
    throw Object.assign(new Error('Stored value cannot be serialized as JSON', { cause }), { code: 'STORAGE_CONSISTENCY_ERROR' })
  }
  throw Object.assign(new Error('Stored value has no JSON representation'), { code: 'STORAGE_CONSISTENCY_ERROR' })
}
