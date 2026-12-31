import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import type { SandboxCapabilitySummary, SandboxPlatform } from '@keiko/protocol/domain'
import type { GatewayStatusResponse } from '@keiko/protocol/gateway'

export type GatewayCapabilitiesPhase = 'loading' | 'ready' | 'error'

/** 实例级 Gateway 能力与本地沙盒可用性状态；全页所有入口共享同一份真相源。 */
export interface GatewayCapabilitiesState {
  phase: GatewayCapabilitiesPhase
  error: string | null
  platform: SandboxPlatform | null
  sandbox: SandboxCapabilitySummary | null
  sandboxDeclared: boolean
  managedBrowser: boolean
  terminal: boolean
  chatAttachments: boolean
  sandboxChatAttachments: boolean
  mcpDirectCatalog: boolean
  chatImages: boolean
  inlineCommands: boolean
  inlineReferences: boolean
  planImplementation: boolean
  notificationsStream: boolean
  orcaTokenPlan: boolean
  automations: boolean
}

/** 面向智能体新增、详情和新建会话入口的统一沙盒选项判定结果。 */
export interface SandboxSelectionState {
  selectable: boolean
  /** 明确区分检查中、读取失败、旧服务未声明、平台不支持和 Linux 自检失败。 */
  kind: 'available' | 'loading' | 'error' | 'legacy_unsupported' | 'unavailable'
  /** 始终展示在选项旁边的可读原因文案（绝不依赖悬浮提示）。 */
  reason: string
}

const INITIAL_CAPABILITIES_STATE: GatewayCapabilitiesState = {
  phase: 'loading',
  error: null,
  platform: null,
  sandbox: null,
  sandboxDeclared: false,
  managedBrowser: false,
  terminal: false,
  chatAttachments: false,
  sandboxChatAttachments: false,
  mcpDirectCatalog: false,
  chatImages: false,
  inlineCommands: false,
  inlineReferences: false,
  planImplementation: false,
  notificationsStream: false,
  orcaTokenPlan: false,
  automations: false,
}

export const gatewayCapabilitiesStore = createStore<GatewayCapabilitiesState>()(() => ({
  ...INITIAL_CAPABILITIES_STATE,
}))

/** 应用最新的 Gateway 状态响应并同步所有能力标记与沙盒摘要。 */
export function applyGatewayCapabilities(status: GatewayStatusResponse): void {
  const sandboxDeclared = status.capabilities.includes('sandbox-execution') && Boolean(status.sandbox)
  gatewayCapabilitiesStore.setState({
    phase: 'ready',
    error: null,
    platform: status.platform ?? status.sandbox?.platform ?? null,
    sandbox: status.sandbox ?? null,
    sandboxDeclared,
    managedBrowser: status.capabilities.includes('managed-browser'),
    terminal: status.capabilities.includes('workspace-terminal'),
    chatAttachments: status.capabilities.includes('chat-attachments'),
    sandboxChatAttachments: status.capabilities.includes('sandbox-chat-attachments'),
    mcpDirectCatalog: status.capabilities.includes('mcp-direct-catalog'),
    chatImages: status.capabilities.includes('chat-images'),
    inlineCommands: status.capabilities.includes('inline-commands'),
    inlineReferences: status.capabilities.includes('inline-references'),
    planImplementation: status.capabilities.includes('plan-implementation'),
    notificationsStream: status.capabilities.includes('notifications-stream'),
    orcaTokenPlan: status.capabilities.includes('orca-token-plan'),
    automations: status.capabilities.includes('automations'),
  })
}

/** 标记正在重新探测 Gateway 能力（保留已有字段避免误判，若未就绪则停留在 loading）。 */
export function markGatewayCapabilitiesLoading(): void {
  const current = gatewayCapabilitiesStore.getState()
  if (current.phase !== 'loading') {
    gatewayCapabilitiesStore.setState({ phase: 'loading', error: null })
  }
}

/** 能力读取失败时明确告知调用方，不能把未知状态当成可用或静默改写为本机。 */
export function markGatewayCapabilitiesError(message: string): void {
  gatewayCapabilitiesStore.setState({
    phase: 'error',
    error: message || '无法读取服务端能力状态',
  })
}

/** 切换 Gateway 或登出时彻底重置所有能力状态，不残留上一实例的标记。 */
export function resetGatewayCapabilities(): void {
  gatewayCapabilitiesStore.setState({ ...INITIAL_CAPABILITIES_STATE })
}

/** 统一计算当前 Gateway 下「沙盒」是否可选及紧邻展示的原因文案。 */
export function resolveSandboxSelectionState(state: GatewayCapabilitiesState): SandboxSelectionState {
  if (state.phase === 'loading') {
    return {
      selectable: false,
      kind: 'loading',
      reason: '正在检查服务端沙盒能力…',
    }
  }
  if (state.phase === 'error') {
    return {
      selectable: false,
      kind: 'error',
      reason: `无法确认服务端沙盒能力${state.error ? `（${state.error}）` : ''}，请刷新重试。`,
    }
  }
  if (!state.sandboxDeclared || !state.sandbox) {
    return {
      selectable: false,
      kind: 'legacy_unsupported',
      reason: '当前 Gateway 版本未声明本地沙盒能力，请升级服务后再试。',
    }
  }
  if (state.sandbox.available) {
    return {
      selectable: true,
      kind: 'available',
      reason: '',
    }
  }
  const fallbackMessage = state.sandbox.platform === 'darwin'
    ? '沙盒仅支持 Linux，当前服务运行在 macOS。'
    : state.sandbox.platform === 'win32'
      ? '沙盒仅支持 Linux，当前服务运行在 Windows。'
      : state.sandbox.status === 'disabled'
        ? '沙盒模式已在服务端配置中显式关闭（sandbox.enabled = false）。'
        : '当前服务端沙盒隔离自检未通过，暂不可启用沙盒。'
  return {
    selectable: false,
    kind: 'unavailable',
    reason: state.sandbox.message || fallbackMessage,
  }
}

/** React Hook：响应式订阅实例级 Gateway 能力与沙盒可用性。 */
export function useGatewayCapabilities(): GatewayCapabilitiesState {
  return useStore(gatewayCapabilitiesStore)
}
