import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { KeikoServiceOperationOwner } from '@keiko/protocol/gateway'
import { assertUpdatePath, isUpdateProcessAlive, readUpdateJson, updateProcessIdentity, writeUpdateJson } from './web-update-state.js'
import { clearExitedServiceOperationChildren, isServiceOperationOwner } from './service-operation-processes.js'
import { updateError } from './update-error.js'

/** 安装、更新及完整卸载共用排他锁；原协调器或登记子命令尚未退出时不能接管。 */
export function acquireServiceOperationLock(installDir: string): () => void {
  const directory = path.join(installDir, '.service-operation.lock')
  const recovery = path.join(installDir, '.service-operation-reclaim.lock')
  assertUpdatePath(directory, true)
  assertUpdatePath(recovery, true)
  const identity = updateProcessIdentity(process.pid)
  if (!identity) throw updateError('KEIKO_UPDATE_STATE_INVALID', '无法确定安装协调器身份。')
  const claim: KeikoServiceOperationOwner = { ...identity, claimId: crypto.randomUUID() }
  let recovering = false
  let acquired = false
  const assertOwner = () => {
    if (JSON.stringify(readUpdateJson(path.join(directory, 'owner.json'))) !== JSON.stringify(claim)) {
      throw updateError('KEIKO_UPDATE_BUSY', '安装锁归属发生变化。')
    }
  }
  const removeOwnedLock = () => {
    assertOwner()
    clearExitedServiceOperationChildren(directory, claim)
    fs.unlinkSync(path.join(directory, 'owner.json'))
    fs.rmdirSync(directory)
  }
  const create = () => {
    fs.mkdirSync(directory, { mode: 0o700 })
    writeUpdateJson(path.join(directory, 'owner.json'), claim)
    acquired = true
  }
  // 恢复保护只串行化“核验旧锁→移除旧锁→创建新锁”；保护本身残留时保持未知，不能继续删锁。
  if (fs.existsSync(recovery)) throw updateError('KEIKO_UPDATE_BUSY', '安装锁恢复保护仍存在；请核对其 owner.json、原事务和进程，不能并发接管或直接删锁。')
  if (fs.existsSync(directory)) {
    try { fs.mkdirSync(recovery, { mode: 0o700 }); recovering = true }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw updateError('KEIKO_UPDATE_BUSY', '其他协调器正在核验安装锁恢复。')
      throw error
    }
    try {
      writeUpdateJson(path.join(recovery, 'owner.json'), claim)
      // 必须在持有恢复保护后重读；先前观察到的死 owner 可能已经被其他恢复器换成活 owner。
      const owner = readUpdateJson(path.join(directory, 'owner.json'))
      if (!isServiceOperationOwner(owner) || isUpdateProcessAlive(owner)) throw updateError('KEIKO_UPDATE_BUSY', '安装锁归属未知或协调器仍在运行。')
      clearExitedServiceOperationChildren(directory, owner)
      fs.unlinkSync(path.join(directory, 'owner.json'))
      fs.rmdirSync(directory)
      create()
    } finally {
      if (JSON.stringify(readUpdateJson(path.join(recovery, 'owner.json'))) !== JSON.stringify(claim)) {
        // eslint-disable-next-line no-unsafe-finally -- 恢复保护归属已被外部替换时必须阻断后续清理并报错
        throw updateError('KEIKO_UPDATE_BUSY', '安装锁恢复保护归属未知，原记录保留。')
      }
      fs.unlinkSync(path.join(recovery, 'owner.json'))
      fs.rmdirSync(recovery)
    }
  } else {
    try { create() }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw updateError('KEIKO_UPDATE_BUSY', '其他协调器已取得安装锁。')
      throw error
    }
  }
  // 新建者若恰好落在恢复器移走旧锁后的间隙，主动撤销自己的空锁，不与恢复器同时进入事务。
  if (!recovering && fs.existsSync(recovery)) {
    if (acquired) removeOwnedLock()
    throw updateError('KEIKO_UPDATE_BUSY', '安装锁恢复正在交接，请等待原恢复器完成。')
  }
  assertOwner()
  return () => {
    removeOwnedLock()
  }
}
