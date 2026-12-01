import { useEffect, useMemo, useState } from 'react'
import type { JsonValue, JsonSchema } from '@keiko/protocol/extension'

/** 表单只接管"对象 + 标量属性"这一类 Schema；其余结构退回 JSON 文本编辑。 */
type FieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum'

interface Field {
  key: string
  kind: FieldKind
  title: string
  description?: string
  required: boolean
  defaultValue?: JsonValue
  options?: JsonValue[]
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  pattern?: string
  multiline?: boolean
}

interface FormModel {
  fields: Field[]
  additionalAllowed: boolean
}

/**
 * 解析受支持的 Schema 子集。
 * 组合关键字（allOf/anyOf/oneOf/not/const）、数组与嵌套对象都视为复杂结构，交给 JSON 模式，
 * 避免表单做出与宿主校验不一致的猜测。
 */
function parseModel(schema: JsonSchema | undefined): FormModel | undefined {
  if (!schema || schema.type !== 'object') return undefined
  if (schema.allOf || schema.anyOf || schema.oneOf || schema.not || 'const' in schema) return undefined
  const properties = schema.properties
  if (properties === undefined) return { fields: [], additionalAllowed: schema.additionalProperties !== false }
  if (typeof properties !== 'object' || Array.isArray(properties) || properties === null) return undefined
  const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : []
  const fields: Field[] = []
  for (const [key, raw] of Object.entries(properties as Record<string, JsonSchema>)) {
    const field = parseField(key, raw, required.includes(key))
    if (!field) return undefined
    fields.push(field)
  }
  return { fields, additionalAllowed: schema.additionalProperties !== false }
}

function parseField(key: string, schema: JsonSchema, required: boolean): Field | undefined {
  if (schema.allOf || schema.anyOf || schema.oneOf || schema.not || 'const' in schema) return undefined
  const title = typeof schema.title === 'string' && schema.title.trim() ? schema.title : key
  const base = {
    key,
    title,
    required,
    ...(typeof schema.description === 'string' ? { description: schema.description } : {}),
    ...(schema.default !== undefined ? { defaultValue: schema.default } : {}),
    ...(typeof schema.pattern === 'string' ? { pattern: schema.pattern } : {}),
  }
  if (Array.isArray(schema.enum) && schema.enum.length) {
    const kind: FieldKind | undefined = schema.type === 'boolean' ? 'boolean' : schema.type === 'number' || schema.type === 'integer' ? 'number' : 'enum'
    return kind === 'number' ? undefined : { ...base, kind: kind === 'boolean' ? 'boolean' : 'enum', options: schema.enum }
  }
  switch (schema.type) {
    case 'string':
      return {
        ...base,
        kind: 'string',
        ...(typeof schema.minLength === 'number' ? { minLength: schema.minLength } : {}),
        ...(typeof schema.maxLength === 'number' ? { maxLength: schema.maxLength } : {}),
        multiline: (typeof schema.maxLength === 'number' && schema.maxLength > 200 && !/(?:url|uri|endpoint)$/i.test(key)) || key.toLowerCase().includes('prompt'),
      }
    case 'number':
    case 'integer':
      return {
        ...base,
        kind: schema.type,
        ...(typeof schema.minimum === 'number' ? { minimum: schema.minimum } : {}),
        ...(typeof schema.maximum === 'number' ? { maximum: schema.maximum } : {}),
      }
    case 'boolean':
      return { ...base, kind: 'boolean' }
    default:
      return undefined
  }
}

/** 与宿主一致的结构校验；只用于提前提示，最终以 Gateway 校验结果为准。 */
function checkField(field: Field, value: JsonValue | undefined): string | undefined {
  if (value === undefined || value === '') return field.required ? '必填' : undefined
  if (field.kind === 'boolean') {
    if (typeof value !== 'boolean') return '需为布尔值'
    if (field.options && !field.options.includes(value)) return '取值不在允许范围'
    return undefined
  }
  if (field.kind === 'number' || field.kind === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '需为数字'
    if (field.kind === 'integer' && !Number.isInteger(value)) return '需为整数'
    if (field.minimum !== undefined && value < field.minimum) return `不得小于 ${field.minimum}`
    if (field.maximum !== undefined && value > field.maximum) return `不得大于 ${field.maximum}`
    return undefined
  }
  if (typeof value !== 'string') return '需为字符串'
  const size = [...value].length
  if (field.minLength !== undefined && size < field.minLength) return `至少 ${field.minLength} 个字符`
  if (field.maxLength !== undefined && size > field.maxLength) return `最多 ${field.maxLength} 个字符`
  if (field.pattern) {
    try { if (!new RegExp(field.pattern, 'u').test(value)) return '格式不符合要求' } catch { return undefined }
  }
  return undefined
}

export interface ExtensionConfigFormProps {
  schema: JsonSchema | undefined
  value: Record<string, JsonValue>
  onChange: (next: Record<string, JsonValue>) => void
  disabled?: boolean
  /** 只写输入使用密码框，不提供 JSON 编辑、默认值或明文回显；空值表示保留原值。 */
  sensitive?: boolean
  idPrefix?: string
}

/**
 * 按配置 Schema 生成表单；复杂 Schema 或用户主动切换时使用 JSON 文本。
 * 不静默丢字段：表单模式下保留未在 properties 中声明的键，交由宿主判定。
 */
export function ExtensionConfigForm({ schema, value, onChange, disabled = false, sensitive = false, idPrefix = 'extension-config' }: ExtensionConfigFormProps) {
  const schemaKey = schema ? JSON.stringify(schema) : ''
  const model = useMemo(() => (schemaKey ? parseModel(JSON.parse(schemaKey) as JsonSchema) : undefined), [schemaKey])
  const [jsonMode, setJsonMode] = useState(model === undefined)
  const valueKey = sensitive ? '' : JSON.stringify(value, null, 2)
  const [text, setText] = useState(valueKey)
  const [textError, setTextError] = useState('')

  useEffect(() => { setJsonMode(model === undefined) }, [model])
  useEffect(() => { setText(valueKey) }, [valueKey])

  if (!model) {
    if (sensitive) return <p role="alert" className="text-xs text-destructive">凭据字段格式不受支持，请更新扩展。</p>
    return <div className="space-y-1">
      <textarea aria-label="扩展配置 JSON" disabled={disabled} className="min-h-32 w-full rounded border p-2 font-mono text-xs" value={text}
        onChange={(event) => {
          setText(event.target.value)
          try {
            const parsed: unknown = JSON.parse(event.target.value)
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须是 JSON 对象')
            setTextError('')
            onChange(parsed as Record<string, JsonValue>)
          } catch (cause) { setTextError(cause instanceof Error ? cause.message : 'JSON 无效') }
        }} />
      {textError && <p role="alert" className="text-xs text-destructive">{textError}</p>}
      <p className="text-xs text-muted-foreground">该扩展配置包含嵌套或组合结构，仅提供 JSON 编辑；保存时由 Gateway 校验。</p>
    </div>
  }

  const setField = (field: Field, raw: JsonValue | undefined) => {
    const next = { ...value }
    if (raw === undefined || sensitive && raw === '') delete next[field.key]
    else next[field.key] = raw
    onChange(next)
  }

  return <div className="space-y-2">
    {(!jsonMode || sensitive) && model.fields.map((field) => {
      const current = value[field.key]
      const problem = sensitive && current === undefined ? undefined : checkField(field, current)
      const id = `${idPrefix}-${field.key}`
      return <div key={field.key} className="space-y-1">
        <label htmlFor={id} className="flex items-center gap-1 text-xs font-medium">{field.title}{field.required && !sensitive && <span className="text-destructive" aria-hidden>*</span>}</label>
        {field.kind === 'boolean'
          ? <input id={id} type="checkbox" disabled={disabled} checked={current === true} onChange={(event) => setField(field, event.target.checked)} />
          : field.kind === 'enum'
            ? <select id={id} disabled={disabled} className="w-full rounded border p-2 text-xs" value={typeof current === 'string' || typeof current === 'number' ? String(current) : ''}
              onChange={(event) => {
                const picked = (field.options ?? []).find((option) => String(option) === event.target.value)
                setField(field, picked)
              }}>
              <option value="">（未设置）</option>
              {(field.options ?? []).map((option) => <option key={String(option)} value={String(option)}>{String(option)}</option>)}
            </select>
            : field.multiline && !sensitive
              ? <textarea id={id} disabled={disabled} className="min-h-20 w-full rounded border p-2 font-mono text-xs" value={typeof current === 'string' ? current : ''}
                onChange={(event) => setField(field, event.target.value)} />
              : <input id={id} disabled={disabled} className="w-full rounded border p-2 font-mono text-xs"
                type={sensitive ? 'password' : field.kind === 'number' || field.kind === 'integer' ? 'number' : 'text'}
                autoComplete={sensitive ? 'new-password' : undefined}
                placeholder={sensitive ? '直接填写值；留空保留已保存的值' : undefined}
                value={field.kind === 'number' || field.kind === 'integer' ? (typeof current === 'number' ? String(current) : '') : (typeof current === 'string' ? current : '')}
                onChange={(event) => {
                  const raw = event.target.value
                  if (field.kind === 'number' || field.kind === 'integer') {
                    if (raw === '') { setField(field, undefined); return }
                    const parsed = Number(raw)
                    setField(field, Number.isFinite(parsed) ? parsed : raw)
                    return
                  }
                  setField(field, raw)
                }} />}
        {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
      </div>
    })}
    {jsonMode && !sensitive && <div className="space-y-1">
      <textarea aria-label="扩展配置 JSON" disabled={disabled} className="min-h-32 w-full rounded border p-2 font-mono text-xs" value={text}
        onChange={(event) => {
          setText(event.target.value)
          try {
            const parsed: unknown = JSON.parse(event.target.value)
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('配置必须是 JSON 对象')
            setTextError('')
            onChange(parsed as Record<string, JsonValue>)
          } catch (cause) { setTextError(cause instanceof Error ? cause.message : 'JSON 无效') }
        }} />
      {textError && <p role="alert" className="text-xs text-destructive">{textError}</p>}
    </div>}
    {!sensitive && <button type="button" disabled={disabled} className="text-xs underline" onClick={() => {
      if (!jsonMode) setText(JSON.stringify(value, null, 2))
      setJsonMode(!jsonMode)
    }}>{jsonMode ? '返回表单' : '高级：直接编辑 JSON'}</button>}
    {!sensitive && !jsonMode && model.additionalAllowed && <p className="text-xs text-muted-foreground">表单只维护已声明的字段；JSON 中额外的键会原样保留。</p>}
  </div>
}
