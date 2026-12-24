import { lookup } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import { get } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { decryptFile } from '@wecom/aibot-node-sdk'
import { CHAT_IMAGE_LIMITS } from '@keiko/protocol'
import { DEFAULT_USER_AGENT } from '@keiko/protocol/http'
import type { WecomImageSource } from './wecom-message-mapper.js'

const nonPublic = new BlockList()
for (const [base, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(base, prefix, 'ipv4')
for (const [base, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublic.addSubnet(base, prefix, 'ipv6')
}
const globalUnicastV6 = new BlockList()
globalUnicastV6.addSubnet('2000::', 3, 'ipv6')

/** 仅下载已受理企微回调声明的媒体；使用同次校验的 DNS 结果建连，不允许重定向或回传供应商错误。 */
export async function downloadWecomImage(source: WecomImageSource, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > CHAT_IMAGE_LIMITS.maxFileBytes) throw downloadError('ATTACHMENT_TOO_LARGE')
  if (signal.aborted) throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED')
  const url = parseMediaUrl(source.url)
  const aesKey = sdkMediaKey(source.aesKey)
  // 企微媒体填充最多 32 字节；密文流和解密后的原图分别受限。
  const encrypted = await downloadCiphertext(url, maxBytes + 32, signal)
  let image: Buffer
  try { image = decryptFile(encrypted, aesKey) } catch { throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED') }
  if (image.length > maxBytes) throw downloadError('ATTACHMENT_TOO_LARGE')
  return image
}

function parseMediaUrl(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED') }
  const host = url.hostname.replace(/\.$/, '')
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
      !host.includes('.') || isIP(host) || /(?:^|\.)(?:local|localhost|internal|home\.arpa)$/.test(host)) {
    throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED')
  }
  return url
}

/** 使用官方 SDK 解密；长连接文档的原始 UTF-8 密钥在调用 SDK 前转换为其 Base64 入参。 */
function sdkMediaKey(value: string): string {
  if (Buffer.byteLength(value, 'utf8') === 32) return Buffer.from(value, 'utf8').toString('base64')
  if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) {
    const encoded = Buffer.from(value, 'base64').toString('base64')
    if (value === encoded || `${value}=` === encoded) return encoded
  }
  throw downloadError('ATTACHMENT_INVALID')
}

/** TLS 仍验证原域名；只把已检查的公网地址交给底层 socket，不再次解析 DNS。 */
const lookupPublic: LookupFunction = (host, options, callback) => {
  lookup(host, { all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(({ address, family }) => family === 4
      ? nonPublic.check(address, 'ipv4') : family !== 6 || !globalUnicastV6.check(address, 'ipv6') || nonPublic.check(address, 'ipv6'))) {
      callback(downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED'), '')
      return
    }
    const compatible = addresses.filter(({ family }) => !options.family || family === options.family)
    const first = compatible[0]
    if (!first) callback(downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED'), '')
    else if (options.all) callback(null, compatible)
    else callback(null, first.address, first.family)
  })
}

async function downloadCiphertext(url: URL, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { agent: false, rejectUnauthorized: true, lookup: lookupPublic, signal,
      headers: { 'User-Agent': DEFAULT_USER_AGENT, 'Accept-Encoding': 'identity' } }, resolve).once('error', reject)
  }).catch(() => { throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED') })
  try {
    if (response.statusCode !== 200 || (response.headers['content-encoding'] ?? 'identity') !== 'identity') {
      throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED')
    }
    if (Number(response.headers['content-length']) > maxBytes) throw downloadError('ATTACHMENT_TOO_LARGE')
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      if (signal.aborted) throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED')
      const bytes = chunk as Buffer
      size += bytes.length
      if (size > maxBytes) throw downloadError('ATTACHMENT_TOO_LARGE')
      chunks.push(bytes)
    }
    return Buffer.concat(chunks, size)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ATTACHMENT_TOO_LARGE') throw error
    throw downloadError('CHANNEL_IMAGE_DOWNLOAD_FAILED')
  } finally { response.destroy() }
}

function downloadError(code: 'CHANNEL_IMAGE_DOWNLOAD_FAILED' | 'ATTACHMENT_INVALID' | 'ATTACHMENT_TOO_LARGE'): Error & { code: string } {
  return Object.assign(new Error('企业微信图片无法读取'), { code })
}
