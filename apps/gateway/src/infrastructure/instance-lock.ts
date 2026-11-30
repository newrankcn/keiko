import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { STORAGE_ERROR_CODES, KeikoStorageError } from '@keiko/protocol'

export interface LockFileInfo {
  pid: number
  createdAt: string
  hostname: string
}

/**
 * Gateway 宿主进程的单实例锁管理（规格 10.3 节）
 * 确保同一数据根目录同一时间只由一个 Keiko 服务实例独占驱动
 * 消除并发接管竞态与误删风险
 */
export class InstanceLock {
  private isAcquired = false
  private readonly lockFilePath: string

  constructor(lockFilePath: string) {
    this.lockFilePath = lockFilePath
  }

  get acquired(): boolean {
    return this.isAcquired
  }

  /**
   * 尝试获取单实例锁
   * @throws KeikoStorageError(STORAGE_LOCKED) 如果已有活动实例在运行
   */
  acquire(): void {
    if (this.isAcquired) {
      return
    }

    const dir = path.dirname(this.lockFilePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }

    const payload: LockFileInfo = {
      pid: process.pid,
      createdAt: new Date().toISOString(),
      hostname: os.hostname(),
    }
    const payloadStr = JSON.stringify(payload, null, 2)

    // 最多重试 3 次，安全处理死进程锁接管中的并发重命名竞争
    for (let attempt = 0; attempt < 3; attempt++) {
      // 1. 优先尝试独占原子创建（flag: 'wx'）
      try {
        fs.writeFileSync(this.lockFilePath, payloadStr, {
          flag: 'wx',
          mode: 0o600,
        })
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.lockFilePath, 0o600)
          } catch {
            // 忽略
          }
        }
        this.isAcquired = true
        return
      } catch (err: any) {
        if (err.code !== 'EEXIST') {
          throw new KeikoStorageError(
            STORAGE_ERROR_CODES.STORAGE_PERMISSION_DENIED,
            `Failed to acquire instance lock at ${this.lockFilePath}: ${err.message}`,
          )
        }
      }

      // 2. 锁文件已存在 (EEXIST)，读取并严格检验
      let existingInfo: LockFileInfo | null = null
      try {
        const raw = fs.readFileSync(this.lockFilePath, 'utf8')
        existingInfo = JSON.parse(raw)
      } catch {
        existingInfo = null
      }

      if (existingInfo && typeof existingInfo.pid === 'number') {
        const isAlive = this.isProcessAlive(existingInfo.pid)
        if (isAlive) {
          throw new KeikoStorageError(
            STORAGE_ERROR_CODES.STORAGE_LOCKED,
            `Another Keiko instance (PID: ${existingInfo.pid}, started at ${existingInfo.createdAt}) is currently running on this data directory.`,
          )
        }

        // 3. 原进程已明确死亡 (ESRCH)：通过原子重命名争夺清理权，避免并发误删新锁
        const staleRenamePath = `${this.lockFilePath}.stale.${Date.now()}.${crypto.randomUUID().slice(0, 6)}`
        try {
          fs.renameSync(this.lockFilePath, staleRenamePath)
          try {
            fs.rmSync(staleRenamePath, { force: true })
          } catch {
            // 忽略
          }
          // 成功赢得清理权，下一次循环尝试写入新锁
          continue
        } catch {
          // 重命名失败说明已被其他并发竞争进程处理，继续下一次循环
          continue
        }
      } else {
        // 4. 损坏的锁文件：通过原子重命名隔离，绝不无条件就地删除
        const corruptRenamePath = `${this.lockFilePath}.corrupt.${Date.now()}.${crypto.randomUUID().slice(0, 6)}`
        try {
          fs.renameSync(this.lockFilePath, corruptRenamePath)
          try {
            fs.rmSync(corruptRenamePath, { force: true })
          } catch {
            // 忽略
          }
          continue
        } catch {
          continue
        }
      }
    }

    throw new KeikoStorageError(
      STORAGE_ERROR_CODES.STORAGE_LOCKED,
      `Failed to acquire instance lock at ${this.lockFilePath} due to concurrent contention.`,
    )
  }

  /**
   * 释放单实例锁；文件删除失败时保留持锁状态，允许重试。
   */
  release(): void {
    if (!this.isAcquired) {
      return
    }
    if (fs.existsSync(this.lockFilePath)) {
      // 校验锁文件是否仍属于当前进程，防止误删已接管的新实例锁
      try {
        const raw = fs.readFileSync(this.lockFilePath, 'utf8')
        const info = JSON.parse(raw)
        if (info.pid === process.pid) {
          fs.rmSync(this.lockFilePath, { force: true })
        }
      } catch {
        fs.rmSync(this.lockFilePath, { force: true })
      }
    }
    this.isAcquired = false
  }

  /**
   * 探测指定 PID 进程是否存活
   */
  private isProcessAlive(pid: number): boolean {
    if (pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err: any) {
      if (err.code === 'ESRCH') {
        return false // 进程明确不存在
      }
      if (err.code === 'EPERM') {
        return true // 进程存在但无发信号权限
      }
      return false
    }
  }
}

/** 同时锁住数据根和全局库所在位置，避免不同 KEIKO_HOME 共用 DB_PATH。 */
export class StorageInstanceLock {
  private readonly locks: InstanceLock[]

  constructor(paths: { lockFilePath: string; dbPath: string }) {
    let databaseDirectory: string
    try {
      const databaseFile = fs.lstatSync(paths.dbPath)
      if (!databaseFile.isFile() || databaseFile.isSymbolicLink()) {
        throw new KeikoStorageError(
          STORAGE_ERROR_CODES.STORAGE_IDENTITY_MISMATCH,
          `Global database must be a regular file: ${paths.dbPath}`,
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      databaseDirectory = fs.realpathSync(path.dirname(paths.dbPath))
    } catch {
      throw new KeikoStorageError(
        STORAGE_ERROR_CODES.STORAGE_HOME_INVALID,
        `Global database parent directory is unavailable: ${path.dirname(paths.dbPath)}`,
      )
    }
    const canonicalDatabasePath = path.join(databaseDirectory, path.basename(paths.dbPath))
    const lockPaths = new Set([paths.lockFilePath, `${canonicalDatabasePath}.keiko.lock`])
    this.locks = [...lockPaths].sort().map((lockPath) => new InstanceLock(lockPath))
  }

  get acquired(): boolean {
    return this.locks.every((lock) => lock.acquired)
  }

  /** 按固定路径顺序获取；任一冲突立即释放已取得的锁。 */
  acquire(): void {
    try {
      for (const lock of this.locks) lock.acquire()
    } catch (error) {
      try {
        this.release()
      } catch {
        // 保留首次获取失败的原因，失败的锁仍保留持有状态。
      }
      throw error
    }
  }

  /** 尝试释放全部锁；单个失败不跳过其他锁，随后上报并允许重试。 */
  release(): void {
    let releaseError: unknown
    for (const lock of [...this.locks].reverse()) {
      try {
        lock.release()
      } catch (error) {
        releaseError ??= error
      }
    }
    if (releaseError) throw releaseError
  }
}
