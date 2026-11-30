/** 更新错误使用稳定代码；调用方附加结果快照，不泄漏认证正文。 */
export function updateError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}
