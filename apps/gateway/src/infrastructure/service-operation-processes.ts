import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { KeikoServiceOperationChild, KeikoServiceOperationOwner, KeikoUpdateProcess } from '@keiko/protocol/gateway'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { updateError } from './update-error.js'

/**
 * 安装协调器的子命令意图独立落盘，避免阶段记录的整条替换覆盖跨进程登记。
 * 回调传 PID 表示已启动，不传表示已确认 spawn 失败或 close；未知启动事实不能自动清除。
 * 登记时根进程可能已退出，须保留已有进程组记录，等 close 后再核对清理。
 * processGroup 仅用于 Unix detached 命令，清除时额外确认整组退出，不按可能复用的组号发信号。
 */
export function beginServiceOperationSpawn(processGroup = false): ((pid?: number) => void) | undefined {
  const root = process.env.KEIKO_SERVICE_OPERATION_ROOT
  if (!root) return undefined
  if (!path.isAbsolute(root)) throw updateError('KEIKO_UPDATE_STATE_INVALID', '安装子进程登记根无效。')
  const lock = path.join(root, '.service-operation.lock')
  const owner = readUpdateJson(path.join(lock, 'owner.json'))
  if (!isServiceOperationOwner(owner) || !isUpdateProcessAlive(owner)) throw updateError('KEIKO_UPDATE_BUSY', '安装协调器失联，禁止继续启动安装子命令。')
  const directory = path.join(lock, 'children')
  assertUpdatePath(directory, true)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, crypto.randomUUID() + '.json')
  writeUpdateJson(file, { version: 1, coordinator: owner, process: null })
  let processGroupId: number | undefined
  return (pid) => {
    if (pid !== undefined) {
      if (processGroup && process.platform !== 'win32') {
        processGroupId = pid
        // 先登记已取得的组号；根进程可能在读取指纹前退出，但后代仍占用解压目录。
        writeUpdateJson(file, { version: 1, coordinator: owner, process: null, processGroupId })
      }
      const identity = updateProcessIdentity(pid)
      if (identity) writeUpdateJson(file, { version: 1, coordinator: owner, process: identity, processGroupId })
      // 短命命令可能已成为待回收的僵尸；此时不能在登记阶段要求进程组已消失。
      return
    }
    if (processGroupId !== undefined) assertServiceOperationGroupExited(processGroupId)
    assertUpdatePath(file)
    fs.rmSync(file, { force: true })
  }
}

/** 释放或接管安装锁前确认已登记子命令全部退出；未知 spawn、PID 查询错误与外部文件均保持阻塞。 */
export function clearExitedServiceOperationChildren(lock: string, owner: KeikoServiceOperationOwner): void {
  assertUpdatePath(lock, true)
  if (fs.readdirSync(lock).some((name) => !['owner.json', 'children'].includes(name))) {
    throw updateError('KEIKO_UPDATE_BUSY', '安装锁含未知资源，拒绝自动清理。')
  }
  const directory = path.join(lock, 'children')
  assertUpdatePath(directory, true)
  if (!fs.existsSync(directory)) return
  const entries = fs.readdirSync(directory).map((name) => {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw updateError('KEIKO_UPDATE_BUSY', '安装子命令记录含未知文件。')
    const file = path.join(directory, name)
    const value = readUpdateJson(file) as KeikoServiceOperationChild | undefined
    if (!value || value.version !== 1 || !isServiceOperationOwner(value.coordinator) ||
        value.coordinator.pid !== owner.pid || value.coordinator.fingerprint !== owner.fingerprint ||
        value.coordinator.fingerprintVersion !== owner.fingerprintVersion ||
        value.coordinator.claimId !== owner.claimId ||
        (value.processGroupId === undefined || value.process !== null) && (!validIdentity(value.process) || isUpdateProcessAlive(value.process))) {
      throw updateError('KEIKO_UPDATE_BUSY', '安装子命令仍存活或启动事实未知；保留原锁和事务。')
    }
    if (value.processGroupId !== undefined) {
      if (value.process && value.processGroupId !== value.process.pid) throw updateError('KEIKO_UPDATE_BUSY', '安装子命令进程组与根身份不符。')
      assertServiceOperationGroupExited(value.processGroupId)
    }
    return file
  })
  for (const file of entries) fs.unlinkSync(file)
  fs.rmdirSync(directory)
}

/** 只探测 Unix 组是否为空；组号可能已复用或权限未知时保留保护，绝不据此终止任何进程。 */
export function assertServiceOperationGroupExited(groupId: number): void {
  if (process.platform === 'win32' || !Number.isSafeInteger(groupId) || groupId <= 0) {
    throw updateError('KEIKO_UPDATE_STATE_INVALID', '安装子命令进程组记录无效。')
  }
  try { process.kill(-groupId, 0) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return }
  throw updateError('KEIKO_UPDATE_BUSY', `资源命令进程组 ${groupId} 尚未确认退出；临时目录及安装锁保留，请核对原操作。`)
}

/** 校验完整锁归属；旧记录可没有 claimId，损坏的 PID、指纹版本或持有标识均不能用于自动接管。 */
export function isServiceOperationOwner(value: unknown): value is KeikoServiceOperationOwner {
  if (!validIdentity(value)) return false
  const claim = (value as KeikoServiceOperationOwner).claimId
  return claim === undefined || typeof claim === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(claim)
}

function validIdentity(value: unknown): value is KeikoUpdateProcess {
  if (!value || typeof value !== 'object') return false
  const identity = value as KeikoUpdateProcess
  return Number.isSafeInteger(identity.pid) && identity.pid > 0 && typeof identity.fingerprint === 'string' &&
    /^[a-f0-9]{64}$/.test(identity.fingerprint) && (identity.fingerprintVersion === undefined || identity.fingerprintVersion === 2)
}
