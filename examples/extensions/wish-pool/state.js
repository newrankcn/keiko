import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** 扩展自行维护当前版本的 JSON 状态；缺失时从空列表开始，首次更新才落盘。 */
export function openState(directory, validate) {
  const file = path.join(directory, 'state.json')
  let state = []
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (saved.dataVersion !== 1 || !Array.isArray(saved.items)) throw new Error('示例数据版本不兼容')
    state = saved.items
  }
  const check = (items) => {
    if (!Array.isArray(items) || items.length > 200 || !items.every(validate) || new Set(items.map((item) => item.id)).size !== items.length) throw new Error('示例数据格式无效')
  }
  check(state)
  const save = (items) => {
    check(items)
    const temporary = file + '.tmp.' + randomUUID()
    const fd = fs.openSync(temporary, 'wx', 0o600)
    try { fs.writeFileSync(fd, JSON.stringify({ dataVersion: 1, items })); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(temporary, file)
    if (process.platform !== 'win32') { const dir = fs.openSync(directory, 'r'); try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) } }
  }
  return {
    list: () => structuredClone(state),
    // 同步读改写没有 await；写入成功后才替换内存事实，输出不共享内部对象。
    update: (work) => { const next = structuredClone(state); const result = work(next); save(next); state = next; return structuredClone(result) },
  }
}
