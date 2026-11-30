import type {
  SkillCatalogPort,
  SkillCatalogSnapshot,
  SkillDiscoveryContext,
  SkillListResponse,
  SkillResourceDescription,
  SkillSource,
} from '@keiko/protocol'
import { SKILL_RULES_VERSION } from '@keiko/protocol'

const EMPTY_DIGEST = '832a0cefd5787c901f4d333a2759100410242ee83767adf1e5186e86d81d8f31'

/** 内存测试默认使用的空 Skill 目录，禁止扫描宿主真实目录。 */
export class EmptySkillCatalog implements SkillCatalogPort {
  list(context: SkillDiscoveryContext): Promise<SkillListResponse> {
    return Promise.resolve({
      agentId: context.agentId,
      directorySelection: 'agent',
      skills: [],
      diagnostics: [],
    })
  }

  emptySnapshot(): SkillCatalogSnapshot {
    return {
      version: 1,
      rulesVersion: SKILL_RULES_VERSION,
      catalogDigest: EMPTY_DIGEST,
      entries: [],
      diagnostics: [],
    }
  }

  prepare(_context: SkillDiscoveryContext): Promise<SkillCatalogSnapshot> {
    return Promise.resolve(this.emptySnapshot())
  }

  resolve(_snapshot: SkillCatalogSnapshot): Promise<readonly SkillResourceDescription[]> {
    return Promise.resolve([])
  }

  readEntry(_snapshot: SkillCatalogSnapshot, name: string): Promise<{
    name: string
    source: SkillSource
    bundleId: string
    root: string
    content: string
  }> {
    return Promise.reject(Object.assign(new Error(`Skill is not available: ${name}`), { code: 'SKILL_NOT_FOUND' }))
  }

  isPublishedBundlePath(_target: string): boolean {
    return false
  }
}
