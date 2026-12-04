import { useEffect, useRef, useState } from 'react'
import { getDefaultThinkingLevel, getModelThinkingLevels, type ReasoningSummary, type ThinkingLevel, type ThinkingMode } from '@keiko/protocol/domain'
import type { ModelConfigView, ModelProviderView } from '@keiko/protocol/gateway'
import { gatewayClient } from '../../models/gateway/api.js'

/** 模型 ID 改变时读取内置默认值；保留已保存值及请求期间的用户编辑。 */
export function useModelThinking(provider: ModelProviderView | undefined, modelId: string, editing: ModelConfigView | null) {
  const [levels, setLevels] = useState<ThinkingLevel[]>([])
  const [defaultLevel, setDefaultLevel] = useState<ThinkingLevel>('off')
  const [mode, setMode] = useState<ThinkingMode | undefined>()
  const [reasoningSummary, setReasoningSummary] = useState<ReasoningSummary>('off')
  const [maxOutputTokens, setMaxOutputTokens] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const edited = useRef(false)
  const maxOutputTokensEdited = useRef(false)
  const providerId = provider?.id
  const providerApi = provider?.api
  useEffect(() => {
    const saved = editing?.id === modelId ? editing : null
    setLevels(saved ? getModelThinkingLevels(saved) : [])
    setDefaultLevel(saved ? getDefaultThinkingLevel(saved) : 'off')
    setMode(saved?.thinkingMode)
    // 内置目录不提供推理摘要默认值，未保存时按关闭处理。
    setReasoningSummary(saved?.reasoningSummary ?? 'off')
    setError(null)
    edited.current = false
    if (!providerId || !providerApi) {
      setMaxOutputTokens('')
      maxOutputTokensEdited.current = false
      setLoading(false)
      return
    }
    if (saved) {
      setMaxOutputTokens(String(saved.maxOutputTokens))
      maxOutputTokensEdited.current = false
    } else if (!maxOutputTokensEdited.current) {
      setMaxOutputTokens('')
    }
    if (!modelId.trim()) { setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    const timer = setTimeout(() => {
      void gatewayClient.getModelThinkingDefaults(providerId, modelId.trim(), controller.signal).then((defaults) => {
        if (controller.signal.aborted) return
        if (!edited.current) {
          if (!saved?.thinkingLevels) {
            setLevels(defaults.thinkingLevels)
            setDefaultLevel(defaults.defaultThinkingLevel)
          }
          if (!saved?.thinkingMode) setMode(defaults.thinkingMode)
        }
        if (!saved && !maxOutputTokensEdited.current && defaults.maxOutputTokens !== undefined) {
          setMaxOutputTokens(String(defaults.maxOutputTokens))
        }
      }).catch(() => {
        if (!controller.signal.aborted) setError('模型默认值读取失败，可手动设置')
      }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [providerId, providerApi, modelId, editing])
  return {
    levels, defaultLevel, mode, reasoningSummary, maxOutputTokens, loading, error,
    onChange(next: ThinkingLevel[], value: ThinkingLevel) {
      edited.current = true
      setLevels(next)
      setDefaultLevel(value)
    },
    onModeChange(value: ThinkingMode) {
      edited.current = true
      setMode(value)
    },
    onReasoningSummaryChange(value: ReasoningSummary) {
      setReasoningSummary(value)
    },
    onMaxOutputTokensChange(value: string) {
      maxOutputTokensEdited.current = true
      setMaxOutputTokens(value)
    },
  }
}
