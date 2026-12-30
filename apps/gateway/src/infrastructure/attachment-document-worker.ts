import { Buffer } from 'node:buffer'
import { stdin, stdout } from 'node:process'
import { PDFiumLibrary } from '@hyzyla/pdfium'
import pdfiumWasm from '@hyzyla/pdfium/pdfium.wasm'
import { Workbook, initSync, type Cell } from '@kuramajs/excel'
import excelWasm from '@kuramajs/excel/wasm'
import { SaxesParser } from 'saxes'
import { fromBufferPromise, type Entry } from 'yauzl'
import { CHAT_ATTACHMENT_LIMITS, CHAT_DOCUMENT_READ_LIMITS, detectChatDocumentFormat } from '@keiko/protocol/domain'
import type { ChatDocumentCell, ChatDocumentReadResult } from '@keiko/protocol/domain'
import type { DocumentWorkerRequest } from './attachment-document-reader.js'

const MAX_ZIP_ENTRIES = 4_096
const MAX_EXPANDED_BYTES = 64 * 1024 * 1024
const MAX_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_MANIFEST_BYTES = 128 * 1024
const MAX_SHEETS = 512
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const XLSX_WORKBOOK_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'

/** 与宿主选项完全无关；按锁定版本列出 WASM 所需的纯计算回调，文件与系统调用在边界直接拒绝。 */
const PDF_COMPUTE_IMPORTS = new Set([
  'invoke_viii', 'invoke_ii', 'invoke_iii', 'invoke_iiii', 'invoke_iiiii', 'emscripten_errn', '_tzset_js', '_abort_js',
  'emscripten_date_now', '_localtime_js', '_gmtime_js', 'emscripten_resize_heap', '_emscripten_throw_longjmp',
])

function failure(message: string, code = 'ATTACHMENT_INVALID'): Error {
  return Object.assign(new Error(message), { code })
}

function exceeds(): never { throw failure('文档超过解析规模限制，请拆分后重试', 'ATTACHMENT_LIMIT_EXCEEDED') }
function invalidRange(message: string): never { throw failure(message, 'TOOL_ARGUMENT_INVALID') }
function outputTooLarge(): never { throw failure('内容超出工具输出预算，请缩小范围或减少列数', 'TOOL_OUTPUT_TOO_LARGE') }

/** 验证真实 XLSX 内容类型和工作簿入口，同时以实际解包字节数限制 ZIP，不写磁盘、不解析整份工作表。 */
async function validateXlsx(bytes: Buffer): Promise<void> {
  const zip = await fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true })
  try {
    if (zip.entryCount > MAX_ZIP_ENTRIES) exceeds()
    const names = new Set<string>()
    const entries: Entry[] = []
    let declared = 0
    for await (const entry of zip.eachEntry()) {
      if (names.has(entry.fileName) || entry.isEncrypted()) throw failure('不支持加密或重复条目的 Excel 文档')
      names.add(entry.fileName)
      declared += entry.uncompressedSize
      if (declared > MAX_EXPANDED_BYTES || entry.uncompressedSize > MAX_ENTRY_BYTES) exceeds()
      if (!entry.fileName.endsWith('/')) entries.push(entry)
    }
    if (!names.has('xl/workbook.xml') || !names.has('[Content_Types].xml')) throw failure('文件不是支持的 XLSX 工作簿')
    let validType = false
    let expanded = 0
    for (const entry of entries) {
      const manifest = entry.fileName === '[Content_Types].xml'
      if (manifest && entry.uncompressedSize > MAX_MANIFEST_BYTES) exceeds()
      const chunks: Buffer[] = []
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        expanded += chunk.length
        if (expanded > MAX_EXPANDED_BYTES) exceeds()
        if (manifest) chunks.push(chunk)
      }
      if (!manifest) continue
      const xml = new SaxesParser({ xmlns: true })
      xml.on('doctype', () => { throw failure('不支持含 DTD 的 Excel 文档') })
      xml.on('opentag', (tag) => {
        if (tag.uri === CONTENT_TYPES_NS && tag.local === 'Override' && tag.attributes.PartName?.value === '/xl/workbook.xml' &&
            tag.attributes.ContentType?.value === XLSX_WORKBOOK_TYPE) validType = true
      })
      const data = Buffer.concat(chunks)
      const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
      xml.write(new TextDecoder(encoding, { fatal: true }).decode(data)).close()
      if (!validType) throw failure('文件不是支持的 XLSX 工作簿')
    }
    if (!validType) throw failure('文件不是支持的 XLSX 工作簿')
  } finally { zip.close() }
}

/** 附件数据在 PDFium 的 WASM 内处理；仅放行固定回调，拦截文件、环境和其他系统接口。 */
function loadPdfium() {
  return PDFiumLibrary.init({ instantiateWasm(imports, receive) {
    const module = new WebAssembly.Module(pdfiumWasm)
    const allowed: WebAssembly.Imports = { env: {}, wasi_snapshot_preview1: {} }
    for (const { module: namespace, name } of WebAssembly.Module.imports(module)) {
      if (namespace === 'wasi_snapshot_preview1') allowed[namespace]![name] = () => 8 // EBADF
      else if (namespace === 'env' && (/^__syscall_/.test(name) || /^_(mmap|munmap)_js$/.test(name))) allowed.env![name] = () => -13 // EACCES
      else if (namespace === 'env' && PDF_COMPUTE_IMPORTS.has(name) && typeof imports.env?.[name] === 'function') allowed.env![name] = imports.env[name]
      else throw failure('PDF 解析器权限描述不匹配', 'ATTACHMENT_READ_UNAVAILABLE')
    }
    receive(new WebAssembly.Instance(module, allowed), module)
  } })
}

function fits(value: ChatDocumentReadResult, budget: number): boolean { return Buffer.byteLength(JSON.stringify(value)) <= budget }
function isLowSurrogate(text: string, at: number): boolean { return /[\udc00-\udfff]/u.test(text.charAt(at)) }

function pdfExcerpt(text: string, page: number, offset: number, budget: number): ChatDocumentReadResult {
  if (offset > text.length || isLowSurrogate(text, offset)) invalidRange('页内偏移超出范围或切断字符')
  const noText = !text.trim()
  const result = (end: number): ChatDocumentReadResult => ({ format: 'pdf', page, text: text.slice(offset, end), noText,
    nextOffset: end < text.length ? end : null })
  // 完整结果的 nextOffset 更短，先尝试完整页尾，再对有续读的前缀按字节预算二分。
  if (text.length - offset <= budget && fits(result(text.length), budget)) return result(text.length)
  let lo = offset, hi = Math.min(text.length - 1, offset + budget)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(result(mid), budget)) lo = mid
    else hi = mid - 1
  }
  if (isLowSurrogate(text, lo)) lo--
  if (lo <= offset) outputTooLarge()
  return result(lo)
}

async function pdf(bytes: Buffer, request: DocumentWorkerRequest): Promise<ChatDocumentReadResult | null> {
  const library = await loadPdfium().catch((error: unknown) => {
    if ((error as { code?: string }).code === 'ATTACHMENT_READ_UNAVAILABLE') throw error
    throw failure('PDF 解析器不可用', 'ATTACHMENT_READ_UNAVAILABLE')
  })
  try {
    const doc = await library.loadDocument(bytes).catch((error: Error) => {
      if (/password|security scheme/i.test(error.message)) throw failure('暂不支持受密码保护的 PDF')
      throw error
    })
    try {
      const pageCount = doc.getPageCount()
      if (pageCount > CHAT_DOCUMENT_READ_LIMITS.maxPages) exceeds()
      if (pageCount < 1) throw failure('PDF 没有可读取的页面')
      if (request.op === 'inspect') return null
      const { page, offset = 0, sheet, row, column, rows, columns } = request.options
      if ([sheet, row, column, rows, columns].some((item) => item !== undefined) || (page === undefined && offset !== 0)) {
        invalidRange('PDF 只接受页码及页内偏移')
      }
      if (page === undefined) return { format: 'pdf', pageCount }
      if (page > pageCount) invalidRange('页码超出 PDF 范围')
      const source = doc.getPage(page - 1)
      try { return pdfExcerpt(source.getText().replace(/\r\n?/g, '\n'), page, offset, request.budget) }
      finally { source.close() }
    } finally { doc.destroy() }
  } finally { library.destroy() }
}

function summarizeCell(value: Cell, onTruncate: () => void): ChatDocumentCell {
  if (value instanceof Date) return Number.isFinite(value.valueOf()) ? value.toISOString() : null
  if (typeof value !== 'string' || value.length <= 1_024) return value
  onTruncate()
  return value.slice(0, isLowSurrogate(value, 1_024) ? 1_023 : 1_024)
}

async function excel(bytes: Buffer, request: DocumentWorkerRequest): Promise<ChatDocumentReadResult | null> {
  const format = request.format === 'xls' ? 'xls' : 'xlsx'
  if (format === 'xlsx') await validateXlsx(bytes)
  try { initSync({ module: excelWasm }) }
  catch { throw failure('Excel 解析器不可用', 'ATTACHMENT_READ_UNAVAILABLE') }
  const book = Workbook.open(bytes)
  try {
    const sheets = book.sheets()
    if (sheets.length > MAX_SHEETS) exceeds()
    if (!sheets.length) throw failure('Excel 中没有可读取的工作表')
    if (request.op === 'inspect') return null
    const { page, sheet, offset = 0, row = 1, column = 1, rows = 20, columns = 12 } = request.options
    if (page !== undefined || (sheet === undefined && ['row', 'column', 'rows', 'columns'].some((key) => Object.hasOwn(request.options, key))) ||
        (sheet !== undefined && offset !== 0)) invalidRange('Excel 请指定工作表和行列范围，列出目录时才使用偏移')
    const budget = request.budget
    if (sheet === undefined) {
      if (offset > sheets.length) invalidRange('工作表偏移超出范围')
      const result: Extract<ChatDocumentReadResult, { sheets: unknown }> = { format, sheetCount: sheets.length, sheets: [], nextOffset: null }
      for (let i = offset; i < sheets.length; i++) {
        result.sheets.push(sheets[i]!)
        result.nextOffset = i + 1 < sheets.length ? i + 1 : null
        if (!fits(result, budget)) {
          result.sheets.pop()
          if (!result.sheets.length) outputTooLarge()
          result.nextOffset = i
          break
        }
      }
      return result
    }
    if (!sheets.some((item) => item.name === sheet)) invalidRange('找不到指定工作表，请先查看工作表目录')
    const result: Extract<ChatDocumentReadResult, { rows: unknown }> = { format, sheet, column, rows: [], nextRow: null }
    book.forEachRow(sheet, (values, index) => {
      const number = index + 1
      if (number < row) return true
      if (number >= row + rows) { result.nextRow = number; return false }
      const truncatedColumns: number[] = []
      const cells = Array.from({ length: columns }, (_, at) => summarizeCell(values[column - 1 + at] ?? null, () => truncatedColumns.push(column + at)))
      result.rows.push({ row: number, cells, ...(truncatedColumns.length ? { truncatedColumns } : {}) })
      // 按完整行返回，下一次可在原列范围内从 nextRow 续读。
      result.nextRow = number + 1
      if (fits(result, budget)) { result.nextRow = null; return true }
      result.rows.pop()
      if (!result.rows.length) outputTooLarge()
      result.nextRow = number
      return false
    })
    return result
  } finally { book.free() }
}

/** stdin 是宿主组装的定长头与已授权字节；绝不把用户文件名、凭据、目录或命令交给解析进程。 */
async function main(): Promise<void> {
  // 构建只允许解析用内置模块；这里关闭 Node 仍默认提供的 Web 网络入口。
  for (const name of ['fetch', 'WebSocket', 'EventSource']) {
    if (!Reflect.deleteProperty(globalThis, name)) throw failure('无法限制文档解析进程的权限', 'ATTACHMENT_READ_UNAVAILABLE')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stdin) {
    size += (chunk as Buffer).length
    if (size > CHAT_ATTACHMENT_LIMITS.maxFileBytes + 4_100) exceeds()
    chunks.push(chunk as Buffer)
  }
  const input = Buffer.concat(chunks, size)
  if (input.length < 5) throw failure('缺少附件内容')
  const length = input.readUInt32BE()
  if (length < 2 || length > 4_096 || input.length <= length + 4) throw failure('无效的文档读取请求')
  const request = JSON.parse(input.subarray(4, 4 + length).toString('utf8')) as DocumentWorkerRequest
  const bytes = input.subarray(4 + length)
  if (bytes.length > CHAT_ATTACHMENT_LIMITS.maxFileBytes) exceeds()
  if (detectChatDocumentFormat(bytes) !== request.format) throw failure('附件格式与内容不符')
  const result = await (request.format === 'pdf' ? pdf(bytes, request) : excel(bytes, request))
  if (request.op === 'read' && (!result || !fits(result, Math.min(request.budget, CHAT_DOCUMENT_READ_LIMITS.maxOutputBytes)))) outputTooLarge()
  stdout.write(JSON.stringify({ result }))
}

// 第三方错误不透传文件内容、栈或解析器路径。
void main().catch((error: unknown) => {
  const code = (error as { code?: string } | undefined)?.code
  const known = ['ATTACHMENT_INVALID', 'ATTACHMENT_LIMIT_EXCEEDED', 'ATTACHMENT_READ_UNAVAILABLE', 'TOOL_ARGUMENT_INVALID', 'TOOL_OUTPUT_TOO_LARGE']
  const value = error instanceof Error && code && known.includes(code) ? { code, message: error.message }
    : code === 'PASSWORD_PROTECTED' ? { code: 'ATTACHMENT_INVALID', message: '暂不支持受密码保护的 Excel 文档' }
      : { code: 'ATTACHMENT_INVALID', message: '文档损坏、格式不受支持或超过解析资源限制' }
  stdout.write(JSON.stringify({ error: value }))
})
