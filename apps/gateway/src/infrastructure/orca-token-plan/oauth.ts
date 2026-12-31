import { createHash, randomBytes } from 'node:crypto'
import type { OrcaFlowStart, OrcaFlowView } from '@keiko/protocol/gateway'
import { ORCA, orcaError } from './config.js'
import type { OrcaAuthorization } from './authorization.js'

interface PendingFlow extends OrcaFlowView {
  owner: string
  proof: string
  state: string
  verifier: string
  callback: string
  code?: string
}

const random = () => randomBytes(32).toString('base64url')
const view = ({ id, status, expiresAt }: PendingFlow): OrcaFlowView => ({ id, status, expiresAt })

/** 一个实例只有一个可提交的流程。新发起、超时、取消或断开使之前的回调失效。 */
export class OrcaOAuth {
  private flow?: PendingFlow
  private timeout?: NodeJS.Timeout

  constructor(private readonly authorization: OrcaAuthorization, private readonly onAuthorized?: () => Promise<void>) {}

  get authorizing(): boolean {
    return Boolean(this.flow && ['waiting', 'received', 'exchanging'].includes(this.flow.status))
  }

  start(owner: string, callback: string): OrcaFlowStart {
    if (this.flow?.status === 'exchanging') throw orcaError('ORCA_FLOW_INVALID')
    this.clear()
    const flow: PendingFlow = {
      owner, callback, id: random(), proof: random(), state: random(), verifier: random(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(), status: 'waiting',
    }
    this.flow = flow
    this.timeout = setTimeout(() => {
      if (this.flow === flow && this.authorizing) this.finish(flow, 'expired')
    }, 300_000)
    this.timeout.unref()
    const query = new URLSearchParams({
      response_type: 'code', client_id: ORCA.clientId, redirect_uri: callback, scope: ORCA.scopes.join(' '), state: flow.state,
      code_challenge: createHash('sha256').update(flow.verifier, 'ascii').digest('base64url'), code_challenge_method: 'S256',
    })
    return { ...view(flow), authorizationUrl: `${ORCA.issuer}/oauth2/authorize?${query}`, proof: flow.proof }
  }

  /** 公开入口只接收一次授权码；拒绝重复键、错实例、错 issuer 和相互矛盾的结果。 */
  receive(target: string): boolean {
    const flow = this.flow
    if (!flow || flow.status !== 'waiting' || Date.parse(flow.expiresAt) <= Date.now()) return false
    const queryAt = target.indexOf('?')
    if (queryAt < 0 || target.slice(0, queryAt) !== new URL(flow.callback).pathname) return false
    const query = new URLSearchParams(target.slice(queryAt + 1))
    if (query.size !== new Set(query.keys()).size || query.get('state') !== flow.state || query.get('iss') !== ORCA.issuer ||
        query.has('code') === query.has('error')) return false
    if (query.has('error')) {
      this.finish(flow, query.get('error') === 'access_denied' ? 'cancelled' : 'failed')
    } else {
      const code = query.get('code')
      if (!code || !/^[\x21-\x7e]{1,4096}$/.test(code)) return false
      flow.code = code
      flow.status = 'received'
    }
    return true
  }

  private owned(owner: string, id: string): PendingFlow {
    const flow = this.flow
    if (!flow || owner !== flow.owner || id !== flow.id) throw orcaError('ORCA_FLOW_INVALID')
    if (this.authorizing && Date.parse(flow.expiresAt) <= Date.now()) this.finish(flow, 'expired')
    return flow
  }

  poll(owner: string, id: string): OrcaFlowView { return view(this.owned(owner, id)) }

  /** 权限由 HTTP 层实时复核。认领发生在首个 await 前，重复完成请求仅读取已有结果。 */
  async update(owner: string, id: string, proof: unknown, action: 'cancel' | 'complete'): Promise<OrcaFlowView> {
    const flow = this.owned(owner, id)
    if (proof !== flow.proof) throw orcaError('ORCA_FLOW_INVALID')
    if (action === 'cancel' && this.authorizing) this.finish(flow, 'cancelled')
    if (action === 'complete' && flow.status === 'received' && flow.code) {
      flow.status = 'exchanging'
      const current = () => this.flow === flow && flow.status === 'exchanging' && Date.parse(flow.expiresAt) > Date.now()
      try {
        await this.authorization.exchange(flow.code, flow.verifier, current)
        this.finish(flow, 'completed')
      } catch (error) {
        if (current()) this.finish(flow, 'failed')
        throw error
      }
      // 仅认领换码的请求初始化目录；重读完成状态或迟到的取消不重复同步。
      await this.onAuthorized?.()
    }
    return view(flow)
  }

  private finish(flow: PendingFlow, status: OrcaFlowView['status']): void {
    if (this.flow === flow) clearTimeout(this.timeout)
    flow.code = undefined
    flow.state = flow.verifier = ''
    flow.status = status
  }

  clear(): void {
    if (this.flow) this.finish(this.flow, 'cancelled')
    this.flow = undefined
  }
}
