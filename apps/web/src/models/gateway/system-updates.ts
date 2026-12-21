import { createUuid } from '../../ui/uuid.js'
import { compareKeikoVersions, isKeikoRelease } from '@keiko/protocol/gateway'
import type { ApplyKeikoUpdateInput, KeikoDistributionSourceId, KeikoUpdateChannel, KeikoUpdateCheckResult, KeikoUpdateStatus, SystemSettings } from '@keiko/protocol/gateway'
import { applyUpdate, checkForUpdates, getGatewayInstanceId, getGatewayStatus, getSystemSettings, getUpdateStatus,
  isGatewayAuthenticationError, updateSystemSettings } from './api.js'

export const UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60_000
/** 更新检查与跳过水位的统一 localStorage 键；值按持久实例 ID 分组，每项带版本号。 */
export const UPDATE_CACHE_STORAGE_KEY = 'keiko.updates'
const WAKE = 'keiko-update-wake'
interface CheckCache { attemptedAt: number; result?: KeikoUpdateCheckResult; skippedVersion?: string }
interface StoredInstanceUpdateCache extends CheckCache {
  version: 1
  sourceType: SystemSettings['sourceType']
  product: SystemSettings['product']
  target: SystemSettings['target']
  registry: SystemSettings['registry']
  channel: SystemSettings['channel']
}

/** 更新监测与各界面共用的只读展示数据，不随导航重置。 */
export interface UpdateSnapshot {
  settings: SystemSettings | null
  result: KeikoUpdateCheckResult | null
  status: KeikoUpdateStatus | null
  checking: boolean
  saving: boolean
  submitting: boolean
  connectionLost: boolean
  error: string
}
let snapshot: UpdateSnapshot = { settings: null, result: null, status: null, checking: false, saving: false,
  submitting: false, connectionLost: false, error: '' }
const listeners = new Set<() => void>()
const memory = new Map<string, StoredInstanceUpdateCache>()
let checking: Promise<KeikoUpdateCheckResult> | undefined
let submissionKey: string | undefined
let submissionInput: ApplyKeikoUpdateInput | undefined
let submissionUncertainUntil = 0

function emit(value: Partial<UpdateSnapshot>): void {
  snapshot = { ...snapshot, ...value }
  for (const listener of listeners) listener()
}
/** 设置详情和齿轮旁的更新入口共用一次监测与同一份快照。 */
export const systemUpdateStore = {
  getSnapshot: (): Readonly<UpdateSnapshot> => snapshot,
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
}

function gatewayIdentity(): string {
  const instanceId = getGatewayInstanceId()
  if (!instanceId) throw new Error('请先连接 Gateway 再读取实例更新状态')
  return instanceId
}
function isSameUpdateSource(a: Pick<SystemSettings, 'sourceType' | 'product' | 'target' | 'registry' | 'channel'>,
  b: Pick<SystemSettings, 'sourceType' | 'product' | 'target' | 'registry' | 'channel'>): boolean {
  return a.sourceType === b.sourceType && a.product === b.product && a.target === b.target &&
    a.registry === b.registry && a.channel === b.channel
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function readStorageMap(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(UPDATE_CACHE_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
function parseStoredCache(raw: unknown, settings: SystemSettings): CheckCache | null {
  if (!isRecord(raw) || raw.version !== 1) return null
  if (raw.sourceType !== settings.sourceType || raw.product !== settings.product || raw.target !== settings.target ||
    raw.registry !== settings.registry || raw.channel !== settings.channel) return null
  if (typeof raw.attemptedAt !== 'number' || !Number.isFinite(raw.attemptedAt) || raw.attemptedAt < 0) return null
  const result = raw.result as KeikoUpdateCheckResult | undefined
  const validResult = Boolean(result && isSameUpdateSource(result, settings) &&
    typeof result.currentVersion === 'string' && typeof result.latestVersion === 'string' &&
    ['update_available', 'up_to_date', 'current_ahead', 'manual_update'].includes(result.status) && Number.isFinite(Date.parse(result.checkedAt)))
  return {
    attemptedAt: raw.attemptedAt,
    ...(validResult && result ? { result: sanitizeCheckResult(result) } : {}),
    ...(typeof raw.skippedVersion === 'string' ? { skippedVersion: raw.skippedVersion } : {}),
  }
}
function buildStoredCache(settings: SystemSettings, cache: CheckCache): StoredInstanceUpdateCache {
  return {
    version: 1,
    sourceType: settings.sourceType,
    product: settings.product,
    target: settings.target,
    registry: settings.registry,
    channel: settings.channel,
    ...cache,
  }
}

/** 无效发布说明不进入页面，版本检查事实仍保留；不让损坏条目进入页面渲染。 */
function sanitizeCheckResult(result: KeikoUpdateCheckResult): KeikoUpdateCheckResult {
  const { releaseNotes, publishedAt, ...base } = result
  let notes: KeikoUpdateCheckResult['releaseNotes']
  if (isKeikoRelease(releaseNotes) && releaseNotes.version === result.latestVersion && releaseNotes.channel === result.channel) {
    try {
      if (releaseNotes.baseVersion === null || compareKeikoVersions(releaseNotes.baseVersion, result.latestVersion) < 0) notes = releaseNotes
    } catch { /* 不展示损坏缓存中的版本基线。 */ }
  }
  return { ...base,
    ...(notes ? { releaseNotes: notes } : {}),
    ...(typeof publishedAt === 'string' && Number.isFinite(Date.parse(publishedAt)) ? { publishedAt } : {}),
  }
}
function readCache(settings: SystemSettings): CheckCache {
  const instanceId = gatewayIdentity()
  try {
    const map = readStorageMap()
    const raw = Object.hasOwn(map, instanceId) ? map[instanceId] : undefined
    const parsed = parseStoredCache(raw, settings)
    if (parsed) {
      memory.set(instanceId, buildStoredCache(settings, parsed))
      return parsed
    }
  } catch { /* 本地存储不可用时保留内存记录。 */ }
  return parseStoredCache(memory.get(instanceId), settings) ?? { attemptedAt: 0 }
}
function saveCache(settings: SystemSettings, value: Partial<CheckCache>): CheckCache {
  const instanceId = gatewayIdentity()
  const next = { ...readCache(settings), ...value }
  const stored = buildStoredCache(settings, next)
  memory.set(instanceId, stored)
  try {
    const map = readStorageMap()
    localStorage.setItem(UPDATE_CACHE_STORAGE_KEY, JSON.stringify({ ...map, [instanceId]: stored }))
  } catch { /* 跳过选择仅在当前页有效。 */ }
  return next
}
function receiveSettings(settings: SystemSettings): void {
  const cached = readCache(settings).result
  const result = cached?.currentVersion === settings.currentVersion && cached.registry === settings.registry &&
    cached.channel === settings.channel ? cached : null
  emit({ settings, result })
}

/** 手动进入系统设置重新读取来源和最近操作。 */
export async function refreshSystemUpdates(signal?: AbortSignal): Promise<void> {
  const settings = await getSystemSettings(signal)
  if (signal?.aborted) return
  receiveSettings(settings)
  const status = await getUpdateStatus(signal)
  if (!signal?.aborted) emit({ status, connectionLost: false })
}

/** 手动查询与自动查询共享在途请求；失败也推进三小时节流，避免网络异常导致刷新风暴。 */
export function checkSystemUpdates(signal?: AbortSignal): Promise<KeikoUpdateCheckResult> {
  if (checking) return checking
  const settings = snapshot.settings
  if (!settings || snapshot.status?.active || snapshot.submitting || snapshot.saving) return Promise.reject(new Error('当前无法检查更新，请稍后重试。'))
  saveCache(settings, { attemptedAt: Date.now() })
  emit({ checking: true, error: '' })
  const request = checkForUpdates(signal).then((response) => {
    const result = sanitizeCheckResult(response)
    saveCache(result, { result, attemptedAt: Date.now() })
    if (snapshot.settings && isSameUpdateSource(snapshot.settings, settings)) {
      emit({ settings: result, result })
    }
    return result
  }).finally(() => { if (checking === request) checking = undefined; emit({ checking: false }); window.dispatchEvent(new Event(WAKE)) })
  checking = request
  return request
}

/** 通道即时保存后按新来源恢复缓存；携带当前 revision 通过 If-Match 防并发覆盖。 */
export async function saveSystemUpdateChannel(channel: KeikoUpdateChannel, signal?: AbortSignal): Promise<void> {
  if (snapshot.status?.active || snapshot.submitting || snapshot.checking || snapshot.saving) return
  emit({ saving: true, error: '' })
  try {
    const settings = await updateSystemSettings({ channel }, signal, snapshot.settings?.revision)
    if (!signal?.aborted) receiveSettings(settings)
  } finally { emit({ saving: false }); window.dispatchEvent(new Event(WAKE)) }
}

/** 更新源即时保存后按新来源切换检查缓存；仅允许在官方预置发行源间切换，携带 revision 防并发覆盖。 */
export async function saveSystemUpdateSource(source: KeikoDistributionSourceId, signal?: AbortSignal): Promise<void> {
  if (snapshot.status?.active || snapshot.submitting || snapshot.checking || snapshot.saving) return
  emit({ saving: true, error: '' })
  try {
    const settings = await updateSystemSettings({ source }, signal, snapshot.settings?.revision)
    if (!signal?.aborted) receiveSettings(settings)
  } finally { emit({ saving: false }); window.dispatchEvent(new Event(WAKE)) }
}

/** 过滤跳过的版本与成功更新前留下的旧候选；手动更新入口不受此筛选影响。 */
export function shouldNotifyUpdate({ result, settings, status }: Readonly<UpdateSnapshot>): boolean {
  if (!result || !settings || result.status !== 'update_available' || status?.active) return false
  try {
    const operation = status?.operation
    if (operation?.state === 'succeeded' &&
        Date.parse(result.checkedAt) <= Date.parse(operation.finishedAt ?? operation.startedAt) &&
        compareKeikoVersions(result.latestVersion, operation.targetVersion) <= 0) return false
    const skipped = readCache(settings).skippedVersion
    return compareKeikoVersions(result.latestVersion, settings.currentVersion) > 0 &&
      (!skipped || compareKeikoVersions(result.latestVersion, skipped) > 0)
  } catch { return false }
}

/** 跳过当前已看到的版本，手动检查与更新仍然可用，后续更高版本重新提示。 */
export function skipSystemUpdate(): void {
  if (!snapshot.settings || !snapshot.result) return
  const skipped = readCache(snapshot.settings).skippedVersion
  try { if (skipped && compareKeikoVersions(skipped, snapshot.result.latestVersion) >= 0) return } catch { /* 损坏的跳过水位由本次明确选择替换。 */ }
  saveCache(snapshot.settings, { skippedVersion: snapshot.result.latestVersion })
  emit({})
}

export function isSystemUpdateSkipped(): boolean {
  return Boolean(snapshot.settings && snapshot.result &&
    readCache(snapshot.settings).skippedVersion === snapshot.result.latestVersion)
}

/** 响应未知时保留幂等键，下一次点击先确认已接受操作，禁止生成重复更新。 */
export async function submitSystemUpdate(): Promise<void> {
  if (snapshot.submitting || snapshot.status?.active || !snapshot.result) return
  emit({ submitting: true, error: '' })
  if (!submissionKey) {
    submissionKey = createUuid()
    submissionInput = { targetVersion: snapshot.result.latestVersion, channel: snapshot.result.channel, registry: snapshot.result.registry,
      ...(snapshot.result.candidate ? { candidate: snapshot.result.candidate } : {}) }
  }
  submissionUncertainUntil = Date.now() + 30_000
  try {
    const previous = await getUpdateStatus()
    if (previous.operation?.idempotencyKey === submissionKey) {
      emit({ status: previous })
      submissionKey = undefined
      submissionInput = undefined
      submissionUncertainUntil = 0
      return
    }
    if (previous.active) { emit({ status: previous }); return }
    const status = await applyUpdate(submissionKey, submissionInput!)
    emit({ status, connectionLost: false })
    submissionKey = undefined
    submissionInput = undefined
    submissionUncertainUntil = 0
    rememberObserved(status)
  } catch (error) {
    const status = (error as { status?: number }).status
    if (status && status >= 400 && status < 500) { submissionKey = undefined; submissionInput = undefined; submissionUncertainUntil = 0 }
    emit({ error: isGatewayAuthenticationError(error) ? (error as Error).message :
      status ? (error as Error).message : '提交结果暂时无法确认，正在查询服务状态；重试将复用同一次操作。' })
    throw error
  } finally { emit({ submitting: false }); window.dispatchEvent(new Event(WAKE)) }
}

const observed = new Set<string>()
const reloaded = new Set<string>()
function rememberObserved(status: KeikoUpdateStatus): void {
  if (!status.operation || (!status.active && status.operation.state !== 'running')) return
  observed.add(status.operation.id)
  try { sessionStorage.setItem('keiko.update.observed:' + gatewayIdentity(), status.operation.id) } catch { /* 内存继续去重。 */ }
}

/** 已认证 App 只装配一次：可见时三小时检查，更新期间两秒查询，断网五秒重连。 */
export function startSystemUpdateMonitoring(onAuthenticationRequired: () => void): () => void {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight = false
  let initialized = false
  const schedule = (delay: number) => {
    clearTimeout(timer)
    if (!controller.signal.aborted && document.visibilityState === 'visible') timer = setTimeout(() => { void tick() }, delay)
  }
  const tick = async () => {
    if (controller.signal.aborted || document.visibilityState !== 'visible' || inFlight) return
    inFlight = true
    try {
      if (!initialized) { await refreshSystemUpdates(controller.signal); initialized = true }
      else if (snapshot.status?.active || snapshot.status?.operation || snapshot.connectionLost || snapshot.submitting) {
        const status = await getUpdateStatus(controller.signal)
        if (!controller.signal.aborted) {
          emit({ status, connectionLost: false })
          if (status.operation?.idempotencyKey === submissionKey) {
            rememberObserved(status); submissionKey = undefined; submissionInput = undefined; submissionUncertainUntil = 0
          }
        }
      }
      if (controller.signal.aborted || document.visibilityState !== 'visible') return
      const status = snapshot.status
      if (status) {
        rememberObserved(status)
        const operation = status.operation
        let wasObserved = operation ? observed.has(operation.id) : false
        try { wasObserved ||= Boolean(operation && sessionStorage.getItem('keiko.update.observed:' + gatewayIdentity()) === operation.id) } catch { /* 内存有效。 */ }
        if (operation && wasObserved && !status.active && operation.state === 'succeeded' && !reloaded.has(operation.id)) {
          const gateway = await getGatewayStatus()
          const desktop = operation.candidate?.manifest.kind === 'desktop'
          const targetServiceVersion = desktop ? operation.candidate!.manifest.serviceVersion : operation.result?.targetVersion
          const applicationMatches = !desktop || gateway.runtimeMode === 'desktop' && gateway.desktopOwner?.appVersion === operation.targetVersion
          if (!controller.signal.aborted && gateway.state === 'ready' && applicationMatches && gateway.version === targetServiceVersion &&
              operation.result?.gateway.runningVersion === gateway.version) {
            reloaded.add(operation.id)
            try { sessionStorage.removeItem('keiko.update.observed:' + gatewayIdentity()) } catch { /* 不跨重载承诺存储可用。 */ }
            window.location.reload()
            return
          }
        }
      }
      if (!snapshot.status?.active && !snapshot.submitting && !snapshot.saving && snapshot.settings) {
        const attempted = readCache(snapshot.settings).attemptedAt
        if (attempted > Date.now() + UPDATE_CHECK_INTERVAL_MS || Date.now() - attempted >= UPDATE_CHECK_INTERVAL_MS) {
          await checkSystemUpdates(controller.signal)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (isGatewayAuthenticationError(error)) onAuthenticationRequired()
        else if (snapshot.status?.active || submissionUncertainUntil > Date.now()) emit({ connectionLost: true })
        // 自动检查失败静默，已记录 attemptedAt；初始化失败短暂退避后重新确认连接。
      }
    } finally {
      inFlight = false
      if (!controller.signal.aborted) {
        if (!initialized || snapshot.connectionLost || submissionUncertainUntil > Date.now()) schedule(5000)
        else if (snapshot.status?.active) schedule(2000)
        else if (snapshot.settings) schedule(Math.max(1000, UPDATE_CHECK_INTERVAL_MS - (Date.now() - readCache(snapshot.settings).attemptedAt)))
      }
    }
  }
  const wake = () => {
    clearTimeout(timer)
    if (!inFlight) schedule(0)
  }
  const storage = (event: StorageEvent) => {
    if (snapshot.settings && event.key === UPDATE_CACHE_STORAGE_KEY) { receiveSettings(snapshot.settings); wake() }
  }
  document.addEventListener('visibilitychange', wake)
  window.addEventListener(WAKE, wake)
  window.addEventListener('storage', storage)
  schedule(0)
  return () => {
    controller.abort(); clearTimeout(timer)
    document.removeEventListener('visibilitychange', wake)
    window.removeEventListener(WAKE, wake)
    window.removeEventListener('storage', storage)
  }
}

