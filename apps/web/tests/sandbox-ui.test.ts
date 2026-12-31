import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileAttachment, Session } from '@keiko/protocol/domain'
import type { ConversationToolView, GatewayStatusResponse } from '@keiko/protocol/gateway'
import {
  applyGatewayCapabilities,
  gatewayCapabilitiesStore,
  markGatewayCapabilitiesError,
  resetGatewayCapabilities,
  resolveSandboxSelectionState,
} from '../src/models/gateway/capabilities-store.js'
import { ExecutionModeRadioGroup } from '../src/app/settings/AgentExecutionModeControls.js'
import { SandboxStatusCard } from '../src/app/settings/SandboxStatusCard.js'
import { ConversationHeader } from '../src/features/conversation/ConversationHeader.js'
import { ToolExecutionDetails, ToolExecutionItem } from '../src/features/conversation/ToolExecutionItem.js'
import { RightSidebarNewTabPage } from '../src/features/sidebar-right/RightSidebarNewTabPage.js'
import { collectRunReports } from '../src/models/conversation/conversation-timeline.js'
import { TooltipProvider } from '../src/ui/tooltip.js'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
  downloadSessionDiagnostics: vi.fn(),
  downloadSessionFile: vi.fn(),
  probeSandboxCapabilities: vi.fn(),
  isGatewayAuthenticationError: () => false,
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
      capabilities: ['runs', 'sandbox-execution', 'sandbox-chat-attachments', 'mcp-direct-catalog'],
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

    expect(gatewayCapabilitiesStore.getState()).toMatchObject({ sandboxChatAttachments: true, mcpDirectCatalog: true })
    resetGatewayCapabilities()
    expect(gatewayCapabilitiesStore.getState()).toMatchObject({ phase: 'loading', automations: false, sandboxChatAttachments: false, mcpDirectCatalog: false })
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

    const probeFailHtml = renderToStaticMarkup(createElement(ExecutionModeRadioGroup, {
      name: 'probe-fail-mode',
      value: 'host',
      sandboxState: {
        selectable: false,
        kind: 'unavailable',
        reason: '未找到可用的 bwrap 可执行文件，请安装 bubblewrap 后点击「重新自检」。',
      },
      onChange: () => undefined,
      onReprobe: () => undefined,
    }))
    expect(probeFailHtml).toContain('重新自检')
  })

  it.each([
    ['SANDBOX_BWRAP_MISSING', 'sandbox.bwrapPath'],
    ['SANDBOX_PYTHON_MISSING', 'sandbox.pythonPath'],
    ['SANDBOX_BWRAP_UNSUPPORTED', '--info-fd'],
    ['SANDBOX_USERNS_RESTRICTED', '用户命名空间'],
    ['SANDBOX_SECCOMP_UNSUPPORTED', 'seccomp 过滤器'],
    ['SANDBOX_PROBE_FAILED', '[Sandbox]'],
  ] as const)('自检失败时保留服务端原因，只显示 %s 对应的排查建议', (reasonCode, hint) => {
    const message = reasonCode === 'SANDBOX_PROBE_FAILED' ? '网络隔离自检未通过。' : '自检失败原因。'
    applyGatewayCapabilities(baseStatus({
      platform: 'linux',
      sandbox: {
        available: false, status: 'probe_failed', platform: 'linux', arch: 'x64',
        reasonCode, message, checkedAt: '2026-12-29T09:00:00.000Z',
      },
    }))
    const html = renderToStaticMarkup(createElement(SandboxStatusCard, {
      capabilities: gatewayCapabilitiesStore.getState(),
      canProbe: false,
    }))
    expect(html).toContain(message)
    expect(html).toContain(hint)
    expect(html).not.toContain('放开非特权')
    expect(html).not.toContain('重新自检')
    if (reasonCode !== 'SANDBOX_USERNS_RESTRICTED') expect(html).not.toContain('用户命名空间')
    if (reasonCode !== 'SANDBOX_BWRAP_MISSING') expect(html).not.toContain('安装 bubblewrap')
    if (reasonCode !== 'SANDBOX_PYTHON_MISSING') expect(html).not.toContain('安装 python3')
  })

  it('renders read-only SandboxStatusCard with runtime packages, auto limits, zero override inputs, and Linux re-probe button', () => {
    const linuxReadyHtml = renderToStaticMarkup(createElement(SandboxStatusCard, {
      capabilities: {
        phase: 'ready',
        error: null,
        platform: 'linux',
        sandboxDeclared: true,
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
        automations: false,
        sandbox: {
          available: true,
          status: 'available',
          platform: 'linux',
          arch: 'x64',
          runtime: { pythonVersion: '3.12.3', packages: ['numpy', 'pandas', 'matplotlib'] },
          effectiveLimits: {
            maxConcurrentExecutions: 4,
            maxResidentInterpreters: 8,
            scriptTimeoutMs: 120_000,
            idleTtlMs: 1_200_000,
            maxLifetimeMs: 7_200_000,
            addressSpaceBytes: 4 * 1024 ** 3,
            workTmpfsBytes: 256 * 1024 ** 2,
            outputsTmpfsBytes: 256 * 1024 ** 2,
            tmpTmpfsBytes: 64 * 1024 ** 2,
            mcpFileDeliveryThresholdBytes: 16 * 1024,
          },
          checkedAt: '2026-12-29T09:00:00.000Z',
        },
      },
    }))
    expect(linuxReadyHtml).toContain('已就绪')
    expect(linuxReadyHtml).toContain('Python 3.12.3')
    expect(linuxReadyHtml).toContain('numpy')
    expect(linuxReadyHtml).toContain('pandas')
    expect(linuxReadyHtml).toContain('4 路')
    expect(linuxReadyHtml).toContain('8 个')
    expect(linuxReadyHtml).toContain('2 分钟')
    expect(linuxReadyHtml).toContain('20 分钟 / 2 小时')
    expect(linuxReadyHtml).toContain('4 GiB')
    expect(linuxReadyHtml).not.toContain('MCP 自动转文件阈值')
    expect(linuxReadyHtml).not.toContain('16 KiB')
    expect(linuxReadyHtml).toContain('重新自检')
    // 只读展示，不允许出现覆盖输入框
    expect(linuxReadyHtml).not.toContain('<input')

    const macHtml = renderToStaticMarkup(createElement(SandboxStatusCard, {
      capabilities: {
        phase: 'ready',
        error: null,
        platform: 'darwin',
        sandboxDeclared: true,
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
        automations: false,
        sandbox: {
          available: false,
          status: 'platform_unsupported',
          platform: 'darwin',
          arch: 'arm64',
          reasonCode: 'SANDBOX_PLATFORM_UNSUPPORTED',
          message: '沙盒仅支持 Linux，当前服务运行在 macOS。',
          checkedAt: '2026-12-29T09:00:00.000Z',
        },
      },
    }))
    expect(macHtml).toContain('平台不支持')
    expect(macHtml).toContain('macOS (arm64)')
    expect(macHtml).not.toContain('重新自检')
    expect(macHtml).not.toContain('<input')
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
    const headerHtml = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ConversationHeader, {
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
      bottomPanelOpen: false,
      onToggleBottomPanel: () => undefined,
      rightSidebarOpen: false,
      activeBuiltinPage: null,
      onToggleBuiltinTab: () => undefined,
      onToggleDetails: () => undefined,
      isSandbox: true,
    }) }))
    expect(headerHtml).toContain('>沙盒<')
    expect(headerHtml).not.toContain('工作区终端')
    expect(headerHtml).not.toContain('展开底部面板')
    expect(headerHtml).not.toContain('文件管理器')
    expect(headerHtml).not.toContain('Git')
    expect(headerHtml).toContain('执行链路')
    expect(headerHtml).toContain('aria-label="会话文件"')
    const tabs = renderToStaticMarkup(createElement(RightSidebarNewTabPage, { openTabIds: new Set<string>(), fileManagerAvailable: true,
      gitAvailable: true, browserAvailable: true, hideWorkspacePages: true, extensions: [], onSelectPage: vi.fn() }))
    expect(tabs).toContain('执行链路')
    expect(tabs).not.toMatch(/文件管理器|Git|浏览器/)

    const report: FileAttachment = { id: 'fil_' + crypto.randomUUID(), kind: 'file', category: 'report', fileName: 'regional-sales.png',
      virtualPath: '/inputs/regional-sales.png', mimeType: 'image/png', byteSize: 4096, sha256: 'a'.repeat(64),
      source: { kind: 'script', runId: 'run_1', toolCallId: 'tc_py_1' } }
    const tool: ConversationToolView = {
      toolCallId: 'tc_py_1',
      name: 'sandbox_python',
      arguments: { code: 'print(1)' },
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
        attachments: [report],
      },
    }
    expect(collectRunReports([tool, tool, { ...tool, name: 'mcp/sales/data' }])).toEqual([report])
    expect(collectRunReports([{ ...tool, name: 'mcp/sales/data' }])).toEqual([])
    const toolHtml = renderToStaticMarkup(createElement(ToolExecutionItem, { tool, sessionId: 'sess_sbx_ui' }))
    expect(toolHtml).toContain('运行 Python 脚本')
    expect(toolHtml).toContain('计算环境已重置')
    expect(toolHtml).toContain('已保存的文件仍在 /inputs/ 中可重新加载')
    expect(toolHtml).toContain('regional-sales.png')

    // 展开态内联展示 sandbox_python 执行的 Python 脚本源码与输出
    const detailsHtml = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ToolExecutionDetails, {
      scriptCode: 'import pandas as pd\nprint(pd.__version__)',
      output: '2.2.3',
    }) }))
    expect(detailsHtml).toContain('Python 脚本')
    expect(detailsHtml).toContain('import pandas as pd')
    expect(detailsHtml).toContain('执行输出')
    expect(detailsHtml).toContain('2.2.3')
  })
})
