import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@keiko/protocol/domain'
import type { ConversationToolView, GatewayStatusResponse } from '@keiko/protocol/gateway'
import {
  applyGatewayCapabilities,
  gatewayCapabilitiesStore,
  markGatewayCapabilitiesError,
  resetGatewayCapabilities,
  resolveSandboxSelectionState,
} from '../src/models/gateway/capabilities-store.js'
import { ExecutionModeRadioGroup } from '../src/app/settings/AgentExecutionModeControls.js'
import { ConversationHeader } from '../src/features/conversation/ConversationHeader.js'
import { ToolExecutionItem } from '../src/features/conversation/ToolExecutionItem.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  downloadSessionDiagnostics: vi.fn(),
  downloadSessionFile: vi.fn(),
}))

vi.mock('../src/ui/dropdown-menu.js', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menu' }, children),
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menuitem' }, children),
  DropdownMenuSeparator: () => createElement('div', { role: 'separator' }),
}))

function baseStatus(overrides: Partial<GatewayStatusResponse> = {}): GatewayStatusResponse {
  return {
    instanceId: 'inst_1',
    pid: 1,
    version: '0.3.8',
    protocolVersion: 1,
    host: '127.0.0.1',
    port: 16370,
    state: 'ready',
    startedAt: '2026-06-01T00:00:00.000Z',
    dataRoot: '/data',
    executable: 'keiko',
    capabilities: ['runs', 'automations', 'sandbox-execution'],
    ...overrides,
  }
}

afterEach(() => {
  resetGatewayCapabilities()
})

describe('Web Gateway capabilities store and sandbox UI safeguards', () => {
  it('tracks loading, error, legacy, non-Linux, and Linux sandbox capability states and resets cleanly', () => {
    // 初始加载态
    expect(resolveSandboxSelectionState(gatewayCapabilitiesStore.getState())).toMatchObject({
      selectable: false,
      kind: 'loading',
    })

    // 能力读取失败
    markGatewayCapabilitiesError('network down')
    expect(resolveSandboxSelectionState(gatewayCapabilitiesStore.getState())).toMatchObject({
      selectable: false,
      kind: 'error',
    })

    // 旧版 Gateway 未声明 sandbox-execution
    applyGatewayCapabilities(baseStatus({ capabilities: ['runs', 'automations'] }))
    expect(resolveSandboxSelectionState(gatewayCapabilitiesStore.getState())).toMatchObject({
      selectable: false,
      kind: 'legacy_unsupported',
    })
    expect(gatewayCapabilitiesStore.getState().automations).toBe(true)

    // macOS Gateway：仅显示 macOS，禁止启用
    applyGatewayCapabilities(baseStatus({
      platform: 'darwin',
      sandbox: {
        available: false,
        status: 'platform_unsupported',
        platform: 'darwin',
        arch: 'arm64',
        reasonCode: 'SANDBOX_PLATFORM_UNSUPPORTED',
        message: '沙盒仅支持 Linux，当前服务运行在 macOS。',
        checkedAt: '2026-06-01T00:00:00.000Z',
      },
    }))
    const macState = resolveSandboxSelectionState(gatewayCapabilitiesStore.getState())
    expect(macState.selectable).toBe(false)
    expect(macState.reason).toBe('沙盒仅支持 Linux，当前服务运行在 macOS。')
    expect(macState.reason).not.toContain('Windows')

    // Linux 通过自检：可选
    applyGatewayCapabilities(baseStatus({
      platform: 'linux',
      sandbox: {
        available: true,
        status: 'available',
        platform: 'linux',
        arch: 'x64',
        checkedAt: '2026-06-01T00:00:00.000Z',
      },
    }))
    expect(resolveSandboxSelectionState(gatewayCapabilitiesStore.getState())).toMatchObject({
      selectable: true,
      kind: 'available',
    })

    // 重置清空所有标记（包含 automations）
    resetGatewayCapabilities()
    expect(gatewayCapabilitiesStore.getState().automations).toBe(false)
    expect(gatewayCapabilitiesStore.getState().phase).toBe('loading')
  })

  it('renders disabled sandbox radio with inline OS reason and preserves migrated sandbox state without downgrading', () => {
    const macReason = {
      selectable: false,
      kind: 'unavailable' as const,
      reason: '沙盒仅支持 Linux，当前服务运行在 macOS。',
    }
    const createHtml = renderToStaticMarkup(createElement(ExecutionModeRadioGroup, {
      name: 'create-mode',
      value: 'host',
      sandboxState: macReason,
      onChange: () => undefined,
    }))
    expect(createHtml).toContain('value="sandbox"')
    expect(createHtml).toContain('disabled=""')
    expect(createHtml).toContain('沙盒仅支持 Linux，当前服务运行在 macOS。')

    const migratedHtml = renderToStaticMarkup(createElement(ExecutionModeRadioGroup, {
      name: 'edit-mode',
      value: 'sandbox',
      persistedMode: 'sandbox',
      sandboxState: macReason,
      onChange: () => undefined,
    }))
    expect(migratedHtml).toContain('沙盒（不可用）')
    expect(migratedHtml).toContain('不会自动改为本机执行')
  })

  it('hides host workspace tools in sandbox ConversationHeader and displays reset notice & file download chip in ToolExecutionItem', () => {
    const sandboxSession: Session = {
      id: 'sess_sbx_ui',
      sessionKey: 'agent:analyst:keiko:desktop:local:sess_sbx_ui',
      agentId: 'analyst',
      projectId: null,
      title: '销售分析',
      mode: 'normal',
      executionMode: 'sandbox',
      status: 'active',
      createdAt: '2026-06-01T00:00:00.000Z',
    }
    const headerHtml = renderToStaticMarkup(createElement(TooltipProvider, {}, createElement(ConversationHeader, {
      isNarrow: false,
      onOpenSidebar: () => undefined,
      currentSession: sandboxSession,
      onRename: async () => undefined,
      handleResumeRun: () => undefined,
      isGatewayHealthy: true,
      prepareGatewayAndInitialize: () => undefined,
      fileManagerAvailable: true,
      gitAvailable: true,
      browserAvailable: true,
      terminalOpen: false,
      onToggleTerminal: () => undefined,
      rightSidebarOpen: false,
      activeBuiltinPage: null,
      onToggleBuiltinTab: () => undefined,
      onToggleDetails: () => undefined,
      isSandbox: true,
    })))
    expect(headerHtml).toContain('>沙盒<')
    expect(headerHtml).not.toContain('工作区终端')
    expect(headerHtml).not.toContain('文件管理器')
    expect(headerHtml).not.toContain('Git')
    expect(headerHtml).toContain('执行链路')

    const tool: ConversationToolView = {
      toolCallId: 'tc_py_1',
      name: 'sandbox_python',
      status: 'succeeded',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:01.000Z',
      result: {
        toolCallId: 'tc_py_1',
        status: 'succeeded',
        output: 'chart generated',
        isTruncated: false,
        durationMs: 120,
        sandboxResetNotice: {
          reset: true,
          reason: 'idle_reclaimed',
          message: '计算环境因空闲超时已回收重置，内存变量已清空，已保存的文件仍在 /inputs/ 中可重新加载。',
        },
        attachments: [{
          id: 'fil_report_1',
          kind: 'file',
          category: 'report',
          fileName: 'regional-sales.png',
          virtualPath: '/inputs/regional-sales.png',
          mimeType: 'image/png',
          byteSize: 4096,
          sha256: 'abc',
          source: { kind: 'sandbox_output', runId: 'run_1', toolCallId: 'tc_py_1' },
        }],
      },
    }
    const toolHtml = renderToStaticMarkup(createElement(ToolExecutionItem, { tool, sessionId: 'sess_sbx_ui' }))
    expect(toolHtml).toContain('运行 Python 脚本')
    expect(toolHtml).toContain('计算环境已重置')
    expect(toolHtml).toContain('已保存的文件仍在 /inputs/ 中可重新加载')
    expect(toolHtml).toContain('regional-sales.png')
  })
})
