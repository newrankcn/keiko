import crypto from 'node:crypto'
import { eq } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import type Database from 'better-sqlite3'
import type { SecretBinding, ToolSecretInjection, ToolSecretProvider, VaultApprovalInput, VaultItemMetadata, VaultView } from '@keiko/protocol'
import { GATEWAY_ERROR_CODES } from '@keiko/protocol/gateway'
import { vaultItems } from './database/schema.js'
import { globalDatabaseSchema } from './database/storage-schema.js'
import { VaultConfigStore } from './vault-config-store.js'

const UVK_AAD = 'keiko:vault:uvk'
const KEY_BYTES = 32

interface VaultCreateInput {
  name: string
  description?: string
}

interface VaultUpdateInput {
  itemId: string
  name?: string
  description?: string
  rotateSecret?: boolean
}

interface PendingApprovalInput extends VaultApprovalInput {
  runId: string
}

/** 实例级秘密保险库；UVK 与审批安全输入只驻留内存，记录和工具响应仅暴露非敏感元数据。 */
export class VaultService implements ToolSecretProvider {
  private readonly configStore: VaultConfigStore
  private readonly database: BetterSQLite3Database<typeof globalDatabaseSchema>
  private readonly pendingInputs = new Map<string, PendingApprovalInput>()
  private uvk?: Buffer
  private uvkLifecycle = 0

  constructor(configFilePath: string, sqlite: Database.Database) {
    this.configStore = new VaultConfigStore(configFilePath)
    this.database = drizzle(sqlite, { schema: globalDatabaseSchema })
  }

  getView(): VaultView {
    const initialized = this.configStore.exists()
    return { initialized, unlocked: initialized && this.uvk !== undefined, items: this.listItems() }
  }

  /** 首次初始化生成随机 UVK；口令只派生 KEK，不与 UVK 或秘密一起持久化。 */
  async initialize(password: string): Promise<VaultView> {
    validatePassword(password)
    if (this.configStore.exists()) this.fail('VAULT_ALREADY_INITIALIZED')
    const uvk = crypto.randomBytes(KEY_BYTES)
    const salt = crypto.randomBytes(16)
    const kek = await deriveKek(password, salt)
    try {
      if (!this.configStore.create({ kdfSalt: salt.toString('base64'), wrappedUvk: encrypt(uvk, kek, UVK_AAD) })) {
        this.fail('VAULT_ALREADY_INITIALIZED')
      }
    } finally {
      kek.fill(0)
      uvk.fill(0)
    }
    return this.getView()
  }

  /** 解锁不推进失效代际，并发正确解锁互不干扰；锁定与改密仍使旧异步操作失效。 */
  async unlock(password: string): Promise<VaultView> {
    validatePassword(password)
    if (!this.configStore.exists()) this.fail('VAULT_NOT_INITIALIZED')
    const lifecycle = this.uvkLifecycle
    const config = this.configStore.read()
    const kek = await deriveKek(password, Buffer.from(config.kdfSalt, 'base64'))
    let uvk: Buffer | undefined
    try {
      uvk = decrypt(config.wrappedUvk, kek, UVK_AAD)
      if (uvk.length !== KEY_BYTES) this.fail('VAULT_UNAVAILABLE')
      this.assertUvkLifecycle(lifecycle)
      this.uvk?.fill(0)
      this.uvk = uvk
    } catch {
      this.fail('VAULT_UNLOCK_FAILED')
    } finally {
      kek.fill(0)
      if (this.uvk !== uvk) uvk?.fill(0)
    }
    return this.getView()
  }

  lock(): VaultView {
    this.clearSecrets()
    return this.getView()
  }

  /** 修改口令只更换盐、KEK 与包装 UVK，记录 DEK 和秘密密文保持不变。 */
  async changePassword(currentPassword: string, newPassword: string): Promise<VaultView> {
    validatePassword(currentPassword)
    validatePassword(newPassword)
    const lifecycle = this.uvkLifecycle
    const uvk = Buffer.from(this.requireUvk())
    try {
      const config = this.configStore.read()
      const currentKek = await deriveKek(currentPassword, Buffer.from(config.kdfSalt, 'base64'))
      try {
        this.assertUvkLifecycle(lifecycle)
        let unwrapped: Buffer | undefined
        try {
          unwrapped = decrypt(config.wrappedUvk, currentKek, UVK_AAD)
          if (unwrapped.length !== uvk.length || !crypto.timingSafeEqual(unwrapped, uvk)) {
            this.fail('VAULT_UNLOCK_FAILED')
          }
        } catch {
          this.fail('VAULT_UNLOCK_FAILED')
        } finally {
          unwrapped?.fill(0)
        }
      } finally {
        currentKek.fill(0)
      }
      const salt = crypto.randomBytes(16)
      const nextKek = await deriveKek(newPassword, salt)
      try {
        this.assertUvkLifecycle(lifecycle)
        this.configStore.write({ kdfSalt: salt.toString('base64'), wrappedUvk: encrypt(uvk, nextKek, UVK_AAD) })
        this.uvkLifecycle += 1
      } finally {
        nextKek.fill(0)
      }
      return this.getView()
    } finally {
      uvk.fill(0)
    }
  }

  search(query?: string): readonly VaultItemMetadata[] {
    const normalized = query?.trim().toLocaleLowerCase()
    const items = this.listItems()
    if (!normalized) return items
    return items.filter((item) => item.name.toLocaleLowerCase().includes(normalized) || item.description?.toLocaleLowerCase().includes(normalized))
  }

  get(itemId: string): VaultItemMetadata {
    return toMetadata(this.requireItem(itemId))
  }

  /** 创建时从当前审批的一次性输入取秘密；秘密和 DEK 不进入参数、事件或工具结果。 */
  async create(input: VaultCreateInput, approvalId?: string): Promise<VaultItemMetadata> {
    const pending = await this.consumeApprovalSecurityInput(approvalId)
    const uvk = this.requireUvk()
    const name = validateName(input.name)
    const description = validateDescription(input.description)
    if (!pending?.value) this.fail('VAULT_SECRET_INPUT_REQUIRED')
    validateSecret(pending.value)
    const itemId = `vault_${crypto.randomUUID()}`
    const dek = crypto.randomBytes(KEY_BYTES)
    const now = new Date().toISOString()
    try {
      const row = {
        itemId,
        name,
        description: description ?? null,
        ciphertext: encrypt(pending.value, dek, valueAad(itemId)),
        wrappedDek: encrypt(dek, uvk, dekAad(itemId)),
        createdAt: now,
        updatedAt: now,
      }
      this.database.insert(vaultItems).values(row).run()
      return toMetadata(row)
    } catch (error) {
      return this.rethrowWriteError(error)
    } finally {
      dek.fill(0)
    }
  }

  /** 元数据更新与秘密轮换共用一条记录；轮换复用 DEK，但生成新的 AES-GCM Nonce。 */
  async update(input: VaultUpdateInput, approvalId?: string): Promise<VaultItemMetadata> {
    const pending = await this.consumeApprovalSecurityInput(approvalId)
    const uvk = this.requireUvk()
    const current = this.requireItem(input.itemId)
    if (pending?.value !== undefined && input.rotateSecret !== true) {
      throw Object.assign(new Error('Secret value requires rotateSecret=true'), { code: 'INVALID_ARGUMENTS' })
    }
    if (input.rotateSecret && !pending?.value) this.fail('VAULT_SECRET_INPUT_REQUIRED')
    if (pending?.value !== undefined) validateSecret(pending.value)
    const now = new Date().toISOString()
    let ciphertext = current.ciphertext
    let dek: Buffer | undefined
    try {
      if (input.rotateSecret) {
        dek = decrypt(current.wrappedDek, uvk, dekAad(current.itemId))
        ciphertext = encrypt(pending!.value!, dek, valueAad(current.itemId))
      }
      const row = {
        ...current,
        name: input.name === undefined ? current.name : validateName(input.name),
        description: input.description === undefined ? current.description : validateDescription(input.description) ?? null,
        ciphertext,
        updatedAt: now,
      }
      this.database.update(vaultItems).set({
        name: row.name,
        description: row.description,
        ciphertext: row.ciphertext,
        updatedAt: now,
      }).where(eq(vaultItems.itemId, current.itemId)).run()
      return toMetadata(row)
    } catch (error) {
      return this.rethrowWriteError(error)
    } finally {
      dek?.fill(0)
    }
  }

  async delete(itemId: string, approvalId?: string): Promise<VaultItemMetadata> {
    await this.consumeApprovalSecurityInput(approvalId)
    this.requireUvk()
    const current = this.requireItem(itemId)
    this.database.delete(vaultItems).where(eq(vaultItems.itemId, current.itemId)).run()
    return toMetadata(current)
  }

  /** 审批路由仅暂存内存安全输入；拒绝、取消、失败和进程退出都会丢弃。 */
  stageApprovalInput(approvalId: string, runId: string, input: VaultApprovalInput): void {
    if (input.password === undefined && input.value === undefined) return
    this.pendingInputs.set(approvalId, { runId, password: input.password, value: input.value })
  }

  discardApprovalInput(approvalId: string): void {
    this.pendingInputs.delete(approvalId)
  }

  /** 仅在批准后按 JSON Pointer 注入秘密，并返回当前调用的临时脱敏词表。 */
  async injectSecrets(
    input: unknown,
    bindings: readonly SecretBinding[],
    context: { approvalId: string; runId: string; toolCallId: string },
  ): Promise<ToolSecretInjection> {
    await this.consumeApprovalSecurityInput(context.approvalId, context.runId)
    const uvk = this.requireUvk()
    const injected = structuredClone(input)
    const secrets: string[] = []
    for (const binding of bindings) {
      validateBinding(binding)
      const item = this.requireItem(binding.itemId)
      const dek = decrypt(item.wrappedDek, uvk, dekAad(item.itemId))
      try {
        const value = decrypt(item.ciphertext, dek, valueAad(item.itemId)).toString('utf8')
        setJsonPointer(injected, binding.argumentPath, `${binding.prefix ?? ''}${value}${binding.suffix ?? ''}`)
        secrets.push(value)
      } finally {
        dek.fill(0)
      }
    }
    return { input: injected, secrets }
  }

  clearSecrets(): void {
    this.uvkLifecycle += 1
    this.uvk?.fill(0)
    this.uvk = undefined
    this.pendingInputs.clear()
  }

  private assertUvkLifecycle(lifecycle: number): void {
    if (this.uvkLifecycle !== lifecycle) this.fail('VAULT_UNAVAILABLE')
  }

  private listItems(): VaultItemMetadata[] {
    return this.database.select().from(vaultItems).orderBy(vaultItems.name, vaultItems.itemId).all().map(toMetadata)
  }

  private requireItem(itemId: string): typeof vaultItems.$inferSelect {
    if (typeof itemId !== 'string' || itemId.length === 0 || itemId.length > 128) this.fail('VAULT_ITEM_NOT_FOUND')
    const item = this.database.select().from(vaultItems).where(eq(vaultItems.itemId, itemId)).get()
    if (!item) this.fail('VAULT_ITEM_NOT_FOUND')
    return item
  }

  private requireUvk(): Buffer {
    if (!this.configStore.exists()) this.fail('VAULT_NOT_INITIALIZED')
    if (!this.uvk) this.fail('VAULT_LOCKED')
    return this.uvk
  }

  private async consumeApprovalSecurityInput(approvalId: string | undefined, runId?: string): Promise<PendingApprovalInput | undefined> {
    const pending = this.consumeApprovalInput(approvalId, runId)
    if (!this.uvk) {
      if (!pending?.password) this.fail('VAULT_LOCKED')
      await this.unlock(pending.password)
    }
    return pending
  }

  private consumeApprovalInput(approvalId: string | undefined, runId?: string): PendingApprovalInput | undefined {
    if (!approvalId) return undefined
    const pending = this.pendingInputs.get(approvalId)
    if (pending && runId !== undefined && pending.runId !== runId) this.fail('VAULT_SECRET_INPUT_REQUIRED')
    this.pendingInputs.delete(approvalId)
    return pending
  }

  /** 名称唯一性由 SQLite 原子约束；仅将该约束冲突投影为稳定业务错误，不回显 SQL 或写入参数。 */
  private rethrowWriteError(error: unknown): never {
    if (error instanceof Error &&
        (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE' &&
        error.message === 'UNIQUE constraint failed: vault_items.name') {
      this.fail('VAULT_NAME_CONFLICT')
    }
    throw error
  }

  private fail(code: keyof typeof VAULT_FAILURES): never {
    throw Object.assign(new Error(VAULT_FAILURES[code]), { code: GATEWAY_ERROR_CODES[code] })
  }
}

const VAULT_FAILURES = {
  VAULT_ALREADY_INITIALIZED: 'Vault is already initialized',
  VAULT_NOT_INITIALIZED: 'Vault is not initialized',
  VAULT_LOCKED: 'Vault is locked',
  VAULT_UNLOCK_FAILED: 'Vault password is incorrect',
  VAULT_ITEM_NOT_FOUND: 'Vault item does not exist',
  VAULT_SECRET_INPUT_REQUIRED: 'Approval security input is required',
  VAULT_NAME_CONFLICT: 'Vault item name already exists',
  VAULT_UNAVAILABLE: 'Vault data is unavailable',
} as const

async function deriveKek(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.argon2('argon2id', {
      message: password,
      nonce: salt,
      parallelism: 4,
      tagLength: KEY_BYTES,
      memory: 65536,
      passes: 3,
    }, (error, key) => {
      if (error) reject(error)
      else resolve(Buffer.from(key))
    })
  })
}

function dekAad(itemId: string): string {
  return `keiko:vault:dek:${itemId}`
}

function valueAad(itemId: string): string {
  return `keiko:vault:value:${itemId}`
}

function encrypt(value: string | Buffer, key: Buffer, aad: string): string {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(aad))
  return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64')
}

function decrypt(encoded: string, key: Buffer, aad: string): Buffer {
  try {
    const payload = Buffer.from(encoded, 'base64')
    if (payload.length < 29) throw new Error('Invalid encrypted payload')
    const nonce = payload.subarray(0, 12)
    const tag = payload.subarray(payload.length - 16)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(Buffer.from(aad))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(payload.subarray(12, -16)), decipher.final()])
  } catch (error) {
    throw Object.assign(new Error('Vault encrypted data is unavailable', { cause: error }), {
      code: GATEWAY_ERROR_CODES.VAULT_UNAVAILABLE,
    })
  }
}

function toMetadata(row: Pick<typeof vaultItems.$inferSelect, 'itemId' | 'name' | 'description' | 'createdAt' | 'updatedAt'>): VaultItemMetadata {
  return {
    itemId: row.itemId,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function validatePassword(password: string): void {
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
    throw Object.assign(new Error('Vault password is required'), { code: GATEWAY_ERROR_CODES.VAULT_SECRET_INPUT_REQUIRED })
  }
}

function validateSecret(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 65536) {
    throw Object.assign(new Error('Vault secret value is required'), { code: GATEWAY_ERROR_CODES.VAULT_SECRET_INPUT_REQUIRED })
  }
}

function validateName(name: string): string {
  const normalized = typeof name === 'string' ? name.trim() : ''
  if (!normalized || normalized.length > 128) throw Object.assign(new Error('Invalid vault item name'), { code: 'INVALID_ARGUMENTS' })
  return normalized
}

function validateDescription(description?: string): string | undefined {
  if (description === undefined) return undefined
  if (typeof description !== 'string' || description.length > 1000) {
    throw Object.assign(new Error('Invalid vault item description'), { code: 'INVALID_ARGUMENTS' })
  }
  return description.trim() || undefined
}

function validateBinding(binding: SecretBinding): void {
  if (!binding || typeof binding.itemId !== 'string' || typeof binding.argumentPath !== 'string' ||
    (binding.prefix !== undefined && typeof binding.prefix !== 'string') ||
    (binding.suffix !== undefined && typeof binding.suffix !== 'string')) {
    throw Object.assign(new Error('Invalid secret binding'), { code: 'INVALID_ARGUMENTS' })
  }
}

/** JSON Pointer 只允许在普通对象和数组中写入，拒绝原型链字段与稀疏数组扩张。 */
function setJsonPointer(input: unknown, pointer: string, value: string): void {
  if (pointer === '') throw Object.assign(new Error('Secret cannot replace the complete tool input'), { code: 'INVALID_ARGUMENTS' })
  if (!pointer.startsWith('/')) throw Object.assign(new Error('Invalid secret argument path'), { code: 'INVALID_ARGUMENTS' })
  const segments = pointer.slice(1).split('/').map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
  if (segments.some((segment) => segment === '__proto__' || segment === 'prototype' || segment === 'constructor')) {
    throw Object.assign(new Error('Invalid secret argument path'), { code: 'INVALID_ARGUMENTS' })
  }
  let target: unknown = input
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!
    if (Array.isArray(target)) {
      if (!/^(0|[1-9]\d*)$/.test(segment)) throw invalidPointer()
      target = target[Number(segment)]
    } else if (isPlainObject(target)) {
      target = target[segment]
    } else {
      throw invalidPointer()
    }
  }
  const leaf = segments.at(-1)!
  if (Array.isArray(target)) {
    if (!/^(0|[1-9]\d*)$/.test(leaf) || Number(leaf) >= target.length) throw invalidPointer()
    target[Number(leaf)] = value
  } else if (isPlainObject(target)) {
    target[leaf] = value
  } else {
    throw invalidPointer()
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function invalidPointer(): Error {
  return Object.assign(new Error('Invalid secret argument path'), { code: 'INVALID_ARGUMENTS' })
}
