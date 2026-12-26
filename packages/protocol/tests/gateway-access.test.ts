import { describe, expect, it } from 'vitest'
import { getGatewayBaseUrl, parseGatewayAccessSettings } from '../src/gateway/access.js'

describe('Gateway 对外地址配置', () => {
  it('保留原有默认和显式路径，并从规范对外地址派生实际挂载路径', () => {
    expect(parseGatewayAccessSettings(undefined)).toEqual({})
    expect(parseGatewayAccessSettings({ basePath: '/keiko/' })).toEqual({ basePath: '/keiko' })
    expect(parseGatewayAccessSettings({ publicUrl: 'HTTPS://Tools.Example.COM:443/' })).toEqual({
      publicUrl: 'https://tools.example.com', basePath: '/',
    })
    const configured = { publicUrl: 'http://tools.example.com:8080/tools/keiko/' }
    expect(parseGatewayAccessSettings(configured)).toEqual({ publicUrl: 'http://tools.example.com:8080/tools/keiko', basePath: '/tools/keiko' })
    expect(configured).toEqual({ publicUrl: 'http://tools.example.com:8080/tools/keiko/' })
    expect(parseGatewayAccessSettings({ publicUrl: 'https://[2001:db8::1]:8443/keiko', basePath: '/keiko/' })).toEqual({
      publicUrl: 'https://[2001:db8::1]:8443/keiko', basePath: '/keiko',
    })
    expect(getGatewayBaseUrl({ host: '0.0.0.0', port: 16369, basePath: '/tools/keiko' })).toBe('http://127.0.0.1:16369/tools/keiko')
  })

  it('拒绝与显式 basePath 矛盾的地址，不把显式根路径当作缺省值', () => {
    expect(() => parseGatewayAccessSettings({ publicUrl: 'https://tools.example.com/keiko', basePath: '/' })).toThrow('path must match gateway.basePath')
    expect(() => parseGatewayAccessSettings({ publicUrl: 'https://tools.example.com', basePath: '/keiko' })).toThrow('path must match gateway.basePath')
  })

  it.each([
    null, 'tools.example.com', 'ftp://tools.example.com', 'https://*.example.com', 'https://.', 'https://tools..example.com',
    'http://0.0.0.0', 'http://[::]', 'https://tools.example.com:0', 'https://tools.example.com:65536',
    'https://tools.example.com:/', 'https://user:password@tools.example.com/keiko',
    'https://tools.example.com/keiko?', 'https://tools.example.com/keiko#', 'https://tools.example.com/keiko\n',
    'https://tools.example.com/keiko//nested', 'https://tools.example.com/keiko/./nested',
    'https://tools.example.com/keiko/../nested', 'https://tools.example.com/keiko/%2e%2e/nested',
    'https://tools.example.com/keiko/%6eested', 'https://tools.example.com/keiko\\nested',
  ])('拒绝非法对外地址 %j', (publicUrl) => {
    expect(() => parseGatewayAccessSettings({ publicUrl })).toThrow(TypeError)
  })
})
