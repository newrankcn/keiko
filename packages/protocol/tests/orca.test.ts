import { describe, expect, it } from 'vitest'
import { composeOrcaModelId, isOrcaModelId, isOrcaProviderId, parseOrcaModelId } from '../src/domain/orca.js'

describe('Orca 套餐模型引用', () => {
  it('使用稳定的虚拟提供商 ID，只按首个斜杠拆分模型名', () => {
    const ref = { packageId: 'pkg00001', modelId: 'vendor/team/model-x' }
    const id = composeOrcaModelId(ref)
    expect(id).toBe('orca-pkg00001/vendor/team/model-x')
    expect(parseOrcaModelId(id)).toEqual(ref)
    expect(isOrcaModelId(id)).toBe(true)
    expect(isOrcaProviderId('orca-pkg00001')).toBe(true)
    expect(composeOrcaModelId({ ...ref, packageId: 'pkg00002' })).not.toBe(id)
  })

  it('不误识别普通提供商、缺失模型、非法套餐或控制字符', () => {
    for (const id of ['orca-custom/x', 'orca-pkg000010/x', 'orca-PKG00001/x', 'orca-pkg00001', 'orca-pkg00001/',
      'orca-pkg00001/a b', 'orca-pkg00001/a\0b', `orca-pkg00001/${'x'.repeat(201)}`]) {
      expect(parseOrcaModelId(id)).toBeUndefined()
      expect(isOrcaModelId(id)).toBe(false)
    }
    expect(() => composeOrcaModelId({ packageId: 'pkg00001/other', modelId: 'x' })).toThrow(TypeError)
  })
})
