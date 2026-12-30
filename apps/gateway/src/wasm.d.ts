/** 仅在随 Gateway 构建的独立附件解析器中由 esbuild 内联，不在运行时加载文件。 */
declare module '@hyzyla/pdfium/pdfium.wasm' {
  const bytes: Uint8Array<ArrayBuffer>
  export default bytes
}

declare module '@kuramajs/excel/wasm' {
  const bytes: Uint8Array<ArrayBuffer>
  export default bytes
}
