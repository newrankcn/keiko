import type { CreateProjectInput, UpdateProjectInput } from '@keiko/protocol'

/** 项目输入的业务限制由 HTTP 与 Extension 共用，路径授权在应用层执行。 */
export function parseCreateProjectInput(value: unknown): CreateProjectInput {
  const body = isRecord(value) ? value : {}
  return {
    name: requiredString(body.name, 'name', 100),
    description: optionalProjectString(body.description, 'description', 500),
    directory: requiredString(body.directory, 'directory', 4096),
    additionalDirectories: parseAdditionalDirectories(body.additionalDirectories),
    agentId: optionalProjectString(body.agentId, 'agentId', 128),
  }
}

/** 项目局部更新仅校验提交字段，未提交字段不覆盖并发编辑。 */
export function parseProjectUpdate(value: unknown): UpdateProjectInput {
  if (!isRecord(value) || !Object.keys(value).length ||
      Object.keys(value).some((key) => !['name', 'description', 'directory', 'additionalDirectories', 'agentId'].includes(key))) {
    throw invalidArguments('project update must contain supported fields')
  }
  return {
    ...(value.name !== undefined ? { name: requiredString(value.name, 'name', 100) } : {}),
    ...(value.description !== undefined ? { description: value.description === null ? null : requiredString(value.description, 'description', 500) } : {}),
    ...(value.directory !== undefined ? { directory: requiredString(value.directory, 'directory', 4096) } : {}),
    ...(value.additionalDirectories !== undefined ? { additionalDirectories: parseAdditionalDirectories(value.additionalDirectories) } : {}),
    ...(value.agentId !== undefined ? { agentId: value.agentId === null ? null : requiredString(value.agentId, 'agentId', 128) } : {}),
  }
}

/** 附加文件夹只接受路径数组；空数组显式清空，真实路径去重由存储统一完成。 */
function parseAdditionalDirectories(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalidArguments('additionalDirectories must be an array of directory paths')
  return value.map((directory) => requiredString(directory, 'additionalDirectories[]', 4096))
}

function requiredString(value: unknown, name: string, maxLength: number): string {
  const result = optionalProjectString(value, name, maxLength)
  if (!result) throw invalidArguments(`${name} must be a non-empty string`)
  return result
}

/** 可选文本统一去除首尾空白并限制长度，未提交保持 undefined。 */
export function optionalProjectString(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw invalidArguments(`${name} must be a non-empty string no longer than ${maxLength}`)
  }
  return value.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidArguments(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' })
}
