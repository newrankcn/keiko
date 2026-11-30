import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { KeikoError, type SecretStorage } from '@keiko/protocol/extension/host'

/** 本扩展独立的密钥文件；不提供目录枚举或跨扩展 key 路径。 */
export function extensionSecrets(directory: string): SecretStorage {
  const file = path.join(directory, '.keiko-secrets.json')
  const key = (value: string) => { if (typeof value !== 'string' || !value || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) throw invalid() }
  const read = (): Record<string, string> => {
    const parent = fs.lstatSync(directory)
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw invalid()
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || stat.size > 256 * 1024 || process.platform !== 'win32' && (stat.mode & 0o077)) throw invalid()
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((item) => typeof item !== 'string')) throw invalid()
      return Object.assign(Object.create(null), value)
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null); throw error }
  }
  const write = (value: Record<string, string>) => {
    const text = JSON.stringify(value)
    if (Buffer.byteLength(text) > 256 * 1024) throw invalid()
    const temporary = `${file}.${crypto.randomUUID()}.tmp`
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600)
      try { fs.writeFileSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(temporary, file)
      if (process.platform !== 'win32') { const fd = fs.openSync(directory, 'r'); try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }
    } finally { fs.rmSync(temporary, { force: true }) }
  }
  return {
    async get(name) { key(name); return read()[name] },
    async store(name, value) { key(name); if (typeof value !== 'string') throw invalid(); const values = read(); values[name] = value; write(values) },
    async delete(name) { key(name); const values = read(); delete values[name]; write(values) },
  }
}
function invalid(): KeikoError { return new KeikoError({ code: 'EXTENSION_SECRETS_INVALID', message: '扩展密钥存储无效', outcome: 'known' }) }
