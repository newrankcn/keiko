import { compareKeikoVersions as compareVersions } from '@keiko/protocol/gateway'

export { compareKeikoVersions as compareVersions } from '@keiko/protocol/gateway'

/** 更新目标不得低于 CLI、已配置服务或仍在运行的服务；未知版本同样失败关闭。 */
export function assertNoDowngrade(target: string, ...current: string[]): void {
  compareVersions(target, target)
  for (const version of current) {
    if (compareVersions(target, version) < 0) {
      throw Object.assign(new Error(`Refusing to downgrade Keiko from ${version} to ${target}`), {
        code: 'KEIKO_UPDATE_DOWNGRADE_BLOCKED',
      })
    }
  }
}
