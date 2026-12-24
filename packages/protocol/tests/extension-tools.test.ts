import { describe, expect, it } from 'vitest'
import { EXTENSION_API_VERSION, activatesAtStartup, describeExtensionTool, parseExtensionToolName, validateExtensionOperation,
  validateExtensionPackage, type ExtensionPackage, type ExtensionToolDeclaration } from '../src/extension/host.js'

const tool: ExtensionToolDeclaration = {
  id: 'inspect.item', description: 'Inspect an item', effect: 'read',
  parameters: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'], additionalProperties: false },
}
const pkg: ExtensionPackage = {
  name: '@example/catalog', version: '1.0.0', type: 'module', engines: { keiko: '>=0.3.5-alpha.1' },
  exports: { '.': './host.js' },
  keiko: { manifestVersion: 1, api: `^${EXTENSION_API_VERSION}`, activationEvents: { host: [] }, contributes: { tools: [tool] } },
}

function withTools(tools: unknown) {
  return { ...pkg, keiko: { ...pkg.keiko, contributes: { tools } } }
}

describe('Host 模型工具公开契约', () => {
  it('允许只有工具的按需 Host，按包与局部 ID 生成稳定身份', () => {
    expect(() => validateExtensionPackage(pkg)).not.toThrow()
    expect(activatesAtStartup(pkg.keiko, 'host')).toBe(false)
    const descriptor = describeExtensionTool(pkg, tool)
    expect(descriptor).toEqual({ extensionId: pkg.name, toolId: tool.id, version: pkg.version,
      name: 'ext/%40example%2Fcatalog/inspect.item', effect: 'read', description: tool.description, parameters: tool.parameters })
    expect(descriptor.parameters).not.toBe(tool.parameters)
    expect(parseExtensionToolName(descriptor.name)).toEqual({ extensionId: pkg.name, toolId: tool.id })
  })

  it.each([
    { tools: [tool, tool] },
    { tools: Array.from({ length: 257 }, (_, i) => ({ ...tool, id: `tool${i}` })) },
    { tools: Array.from({ length: 140 }, (_, i) => ({ ...tool, description: 'x'.repeat(4000), id: `tool${i}` })) },
    { tools: [{ ...tool, id: 'not/local' }] },
    { tools: [{ ...tool, description: ' ' }] },
    { tools: [{ ...tool, effect: 'custom' }] },
    { tools: [{ ...tool, parameters: { type: 'array' } }] },
    { tools: [{ ...tool, parameters: { type: 'object', $ref: '#/other' } }] },
    { tools: [{ ...tool, parameters: { type: 'object', anyOf: [{ properties: { secretBindings: {} } }] } }] },
  ])('拒绝无效工具声明或超限目录 %#', ({ tools }) => {
    expect(() => validateExtensionPackage(withTools(tools))).toThrow(expect.objectContaining({ code: 'EXTENSION_MANIFEST_INVALID' }))
  })

  it('Client 包不能声明工具，也不能只依靠空清单进入按需模式', () => {
    expect(() => validateExtensionPackage({ ...pkg, exports: { './client': './web.js' },
      keiko: { manifestVersion: 1, api: pkg.keiko.api, contributes: { tools: [tool] } },
    })).toThrow(expect.objectContaining({ code: 'EXTENSION_MANIFEST_INVALID' }))
    expect(() => validateExtensionPackage(withTools([]))).toThrow(expect.objectContaining({ code: 'EXTENSION_MANIFEST_INVALID' }))
  })

  it('Agent 业务操作 schema 保持封闭，旧策略不是参数或结果字段', () => {
    expect(() => validateExtensionOperation('agents.create', 'input', [{ id: 'main', accessMode: 'auto' }])).not.toThrow()
    expect(() => validateExtensionOperation('agents.update', 'input', ['main', { name: 'New name' }])).not.toThrow()
    for (const extensionTools of [{}, { 'ext/sample/peek': 'allow' }, 'ignored-on-disk-only']) {
      expect(() => validateExtensionOperation('agents.create', 'input', [{ id: 'main', extensionTools }]))
        .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENTS' }))
      expect(() => validateExtensionOperation('agents.update', 'input', ['main', { name: 'Agent', extensionTools }]))
        .toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENTS' }))
    }
    const view = { id: 'main', modelId: '', accessMode: 'auto', revision: 'sha256:a' }
    expect(() => validateExtensionOperation('agents.get', 'output', view)).not.toThrow()
    expect(() => validateExtensionOperation('agents.get', 'output', { ...view, extensionTools: {} }))
      .toThrow(expect.objectContaining({ code: 'EXTENSION_RESULT_INVALID' }))
  })
})
