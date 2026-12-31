import { randomBytes } from 'node:crypto'
import type { OrcaFlowStart, OrcaFlowView } from '@keiko/protocol/gateway'
import { orcaError } from './config.js'
import type { OrcaAuthorization } from './authorization.js'

interface PendingFlow {
  id: string
  owner: string
  proof: string
  status: OrcaFlowView['status']
  expiresAt: number
  deviceCode?: string
  allowed?: () => boolean
  intervalMs: number
  backoffMs: number
  timer?: NodeJS.Timeout
}

const random = () => randomBytes(32).toString('base64url')
const view = ({ id, status, expiresAt }: PendingFlow): OrcaFlowView => ({ id, status, expiresAt: new Date(expiresAt).toISOString() })

function canAuthorize(allowed?: () => boolean): boolean {
  try { return allowed?.() === true } catch { return false }
}

/** 每个实例只有一个有效流程。Gateway 后台发起设备轮询，浏览器只读进度。 */
export class OrcaOAuth {
  private starting?: symbol
  private flow?: PendingFlow

  constructor(private readonly authorization: OrcaAuthorization, private readonly onAuthorized?: () => Promise<void>) {}

  get authorizing(): boolean {
    return Boolean(this.starting || (this.flow && (this.waiting(this.flow) || this.flow.status === 'syncing')))
  }

  async start(owner: string, allowed: () => boolean): Promise<OrcaFlowStart> {
    if (this.starting || !canAuthorize(allowed)) throw orcaError('ORCA_FLOW_INVALID')
    this.clear()
    const start = this.starting = Symbol()
    try {
      const { deviceCode, userCode, verificationUri, verificationUriComplete, expiresAt, intervalMs } = await this.authorization.requestDeviceAuthorization()
      if (this.starting !== start || !canAuthorize(allowed)) throw orcaError('ORCA_FLOW_INVALID')
      const flow: PendingFlow = {
        owner, id: random(), proof: random(), status: 'waiting', expiresAt, deviceCode, allowed, intervalMs, backoffMs: 0,
      }
      this.flow = flow
      this.schedule(flow, intervalMs)
      return { ...view(flow), userCode, verificationUri, verificationUriComplete, proof: flow.proof }
    } finally {
      if (this.starting === start) this.starting = undefined
    }
  }

  private waiting(flow: PendingFlow): boolean {
    if (this.flow !== flow || flow.status !== 'waiting') return false
    if (Date.now() < flow.expiresAt) return true
    this.finish(flow, 'expired')
    return false
  }

  private canPoll(flow: PendingFlow): boolean {
    if (!this.waiting(flow)) return false
    if (canAuthorize(flow.allowed)) return true
    this.finish(flow, 'cancelled')
    return false
  }

  private schedule(flow: PendingFlow, delay: number): void {
    const next = Math.min(flow.expiresAt, Date.now() + delay)
    const wake = () => {
      const left = next - Date.now()
      if (left <= 0) { void this.pollUpstream(flow); return }
      flow.timer = setTimeout(wake, Math.min(left, 2_147_483_647))
      flow.timer.unref()
    }
    wake()
  }

  private async pollUpstream(flow: PendingFlow): Promise<void> {
    if (!this.canPoll(flow) || !flow.deviceCode) return
    try {
      const result = await this.authorization.pollDeviceGrant(flow.deviceCode, () => this.canPoll(flow), () => this.finish(flow, 'syncing'))
      if (this.flow !== flow) return
      if (result.status === 'accepted') {
        // Token 已提交，取消等待不会撤销；首次目录同步完成（含失败）后再通知原窗口刷新。
        try { await this.onAuthorized?.() } finally { if (this.flow === flow) this.finish(flow, 'completed') }
        return
      }
      if (!this.waiting(flow)) return
      if (result.status === 'retry') {
        flow.backoffMs = Math.min(60_000, 2 * (flow.backoffMs || flow.intervalMs))
        this.schedule(flow, Math.max(flow.intervalMs, flow.backoffMs, result.retryAfterMs))
      } else if (result.status === 'waiting' || result.status === 'slow_down') {
        flow.backoffMs = 0
        if (result.status === 'slow_down') flow.intervalMs += 5000
        this.schedule(flow, flow.intervalMs)
      } else this.finish(flow, result.status)
    } catch { if (this.waiting(flow)) this.finish(flow, 'failed') }
  }

  private owned(owner: string, id: string): PendingFlow {
    const flow = this.flow
    if (!flow || owner !== flow.owner || id !== flow.id) throw orcaError('ORCA_FLOW_INVALID')
    return flow
  }

  /** 同一登录读取本机状态，不触发上游请求。 */
  poll(owner: string, id: string): OrcaFlowView {
    const flow = this.owned(owner, id)
    this.waiting(flow)
    return view(flow)
  }

  /** 原窗口可取消尚未提交的授权；在途签发结果迟到时只撤销，不安装。 */
  cancel(owner: string, id: string, proof: unknown): OrcaFlowView {
    const flow = this.owned(owner, id)
    if (proof !== flow.proof) throw orcaError('ORCA_FLOW_INVALID')
    if (this.waiting(flow)) this.finish(flow, 'cancelled')
    return view(flow)
  }

  private finish(flow: PendingFlow, status: OrcaFlowView['status']): void {
    clearTimeout(flow.timer)
    flow.timer = flow.deviceCode = flow.allowed = undefined
    flow.status = status
  }

  /** 断开、换号和停机都丢弃未完成流程；不会在重启后重用设备码。 */
  clear(): void {
    this.starting = undefined
    if (this.flow) this.finish(this.flow, 'cancelled')
    this.flow = undefined
  }
}
