import path from 'node:path'
import { isSea } from 'node:sea'
import type { KeikoUpdateCheckResult, SystemSettings, UpdateSystemSettingsInput } from '@keiko/protocol/gateway'
import { getGatewayHttpError, KEIKO_DISTRIBUTION_TARGETS } from '@keiko/protocol/gateway'
import { resolveDirectInstallation } from './direct-installation.js'
import { updateError } from './update-support.js'
import { directRegistry } from './registry-download.js'
import { compareVersions } from './semver.js'
import { currentNativeArtifactRoot } from './service-manager/native-artifact.js'
import { changeUpdatePreferences, readUpdatePreferences } from './update-preferences.js'
import { currentServiceBundle } from './service-bundle.js'
import { currentServiceInstallation } from './service-installation.js'
import { DEFAULT_DISTRIBUTION_SOURCE, selectDistribution } from './distribution-client.js'
import { normalizeUpdateRegistry } from './update-support.js'
import { currentDesktopBundle } from './desktop-bundle.js'
import { hashCanonicalRevision } from './settings-manager.js'
import { resourceVersionConflict } from '../transport/http/concurrency.js'

/** Gateway 的更新偏好与只读版本检查；不执行 CLI 更新、下载产物或切换服务。 */
export class SystemSettingsService {
  private readonly preferencesFile: string

  constructor(dataRoot: string, private readonly currentVersion: string) {
    this.preferencesFile = path.join(dataRoot, currentDesktopBundle() ? 'config/desktop-update.json' : 'config/update.json')
  }

  /** 只继承已有通道；更新源采用显式环境或 OSS，避免旧 npm 偏好继续影响检查。 */
  getSettings(): SystemSettings {
    const preferences = readUpdatePreferences(this.preferencesFile)
    const snapshot = this.resolveSnapshot(preferences)
    return { ...snapshot, revision: computeSystemSettingsRevision(snapshot) }
  }

  /** 页面只保存三个公开通道及当前检查源；排他锁内复核可选 expectedRevision 后原子落盘。 */
  updateSettings(input: UpdateSystemSettingsInput, expectedRevision?: string): SystemSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
      !['stable', 'beta', 'alpha'].includes(input.channel)) {
      throw updateError('INVALID_ARGUMENTS', '更新通道只能是 stable、beta 或 alpha，且不能包含其他字段。')
    }
    // 保存前核对完整快照，避免配置已写入后才发现安装归属或更新源无效。
    const settings = this.getSettings()
    const next = changeUpdatePreferences(this.preferencesFile, (current) => {
      if (expectedRevision !== undefined) {
        const latestRevision = computeSystemSettingsRevision(this.resolveSnapshot(current))
        if (latestRevision !== expectedRevision) {
          throw resourceVersionConflict('系统更新偏好已被其他操作修改，请刷新后重试', latestRevision)
        }
      }
      return {
        ...current, version: 1, channel: input.channel, registry: settings.registry, sourceType: settings.sourceType,
      }
    })
    const updated = { ...settings, channel: next.channel }
    return { ...updated, revision: computeSystemSettingsRevision(updated) }
  }

  private resolveSnapshot(preferences: ReturnType<typeof readUpdatePreferences>): Omit<SystemSettings, 'revision'> {
    const desktop = currentDesktopBundle()
    if (desktop) return { channel: preferences?.channel ?? desktop.channel, currentVersion: desktop.appVersion,
      currentServiceVersion: this.currentVersion, registry: desktop.source, sourceType: 'oss-distribution', product: 'desktop', target: desktop.target }
    const bundle = currentServiceBundle()
    if (bundle) {
      const installation = currentServiceInstallation()
      return { channel: preferences?.channel ?? installation?.current.channel ?? 'stable', currentVersion: this.currentVersion,
        registry: directRegistry(process.env.KEIKO_REGISTRY ?? installation?.current.source ?? DEFAULT_DISTRIBUTION_SOURCE),
        sourceType: 'oss-distribution', product: 'service', target: bundle.manifest.target }
    }
    if (!isSea()) return { channel: preferences?.channel ?? 'stable', currentVersion: this.currentVersion,
      registry: normalizeUpdateRegistry(process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY ?? 'https://registry.npmjs.org/'),
      sourceType: 'npm', product: 'service' }
    const direct = resolveDirectInstallation(currentNativeArtifactRoot())
    const target = KEIKO_DISTRIBUTION_TARGETS.find((value) => value === `${process.platform}-${process.arch}`)
    if (!target) throw updateError('KEIKO_UPDATE_UNSUPPORTED_INSTALLATION', '当前平台没有可查询的完整服务包。')
    return {
      channel: preferences?.channel ?? direct?.channel ?? 'stable',
      currentVersion: this.currentVersion,
      registry: directRegistry(process.env.KEIKO_REGISTRY ?? DEFAULT_DISTRIBUTION_SOURCE),
      sourceType: 'legacy-oss', product: 'service', target,
    }
  }

  /** OSS 检查统一读取目标渠道和清单；旧 SEA 只展示版本与换装说明，不生成可执行候选。 */
  async checkForUpdates(interrupted?: AbortSignal): Promise<KeikoUpdateCheckResult> {
    const settings = this.getSettings()
    const timeout = AbortSignal.timeout(15_000)
    const signal = interrupted ? AbortSignal.any([timeout, interrupted]) : timeout
    try {
      signal.throwIfAborted()
      if (settings.sourceType === 'npm') return { ...settings, latestVersion: settings.currentVersion,
        status: 'manual_update', checkedAt: new Date().toISOString(), reason: '当前为普通 npm 或源码安装。请在终端显式停机后使用原 npm 仓库升级；页面不会转换安装来源。' }
      compareVersions(settings.currentVersion, settings.currentVersion)
      const candidate = await selectDistribution(settings.registry, settings.product ?? 'service', settings.target!, { channel: settings.channel, signal })
      signal.throwIfAborted()
      const latestVersion = settings.product === 'desktop' ? candidate.manifest.appVersion! : candidate.manifest.serviceVersion
      const result = { ...settings, latestVersion, checkedAt: new Date().toISOString(),
        ...(candidate.manifest.releaseNotes ? { releaseNotes: candidate.manifest.releaseNotes } : {}) }
      if (settings.sourceType === 'legacy-oss') return { ...result, status: 'manual_update',
        reason: '当前为旧版安装，已从 OSS 查询新版完整服务包。请按原方式停止并卸载旧程序及服务注册，再安装新版完整包；保留业务数据，复用时仍须通过兼容性检查。' }
      const comparison = compareVersions(latestVersion, settings.currentVersion)
      return { ...result, candidate, status: comparison > 0 ? 'update_available' : comparison < 0 ? 'current_ahead' : 'up_to_date' }
    } catch (error) {
      if (timeout.aborted) throw updateError('KEIKO_UPDATE_CHECK_TIMEOUT', '检查更新超时，请稍后重试。')
      if (interrupted?.aborted) throw updateError('KEIKO_UPDATE_DOWNLOAD_FAILED', '检查更新已取消。')
      const code = (error as { code?: string }).code ?? 'KEIKO_UPDATE_DOWNLOAD_FAILED'
      const definition = getGatewayHttpError(code)
      // 只返回登记的诊断，避免底层网络错误包含认证或重定向地址。
      throw updateError(definition.code === 50001 ? 'KEIKO_UPDATE_DOWNLOAD_FAILED' : code,
        definition.code === 50001 ? '无法查询更新源，请稍后重试。' : definition.message)
    }
  }
}

function computeSystemSettingsRevision(settings: Pick<SystemSettings, 'channel' | 'registry' | 'sourceType'>): string {
  return hashCanonicalRevision({
    channel: settings.channel,
    registry: settings.registry,
    sourceType: settings.sourceType ?? null,
  })
}
