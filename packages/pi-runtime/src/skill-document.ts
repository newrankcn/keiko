import { parseFrontmatter } from '@earendil-works/pi-coding-agent'

/** 使用锁定 Pi SDK 的安全 YAML 解析器读取 Skill 元数据与正文，不执行 Skill 内容。 */
export function parseSkillFrontmatter(content: string): {
  frontmatter: Record<string, unknown>
  body: string
} {
  return parseFrontmatter<Record<string, unknown>>(content)
}
