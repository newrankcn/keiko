import crypto from 'node:crypto'

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SALT_BYTES = 16
const JWT_HEADER_SEGMENT = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')

/** 校验通过后的标准 HS256 JWT 载荷。 */
export interface VerifiedJwtPayload {
  /** 用户 ID。 */
  sub: string
  /** 对应 users.token_version，用于安全变更后即时作废旧令牌。 */
  ver: number
  /** 同一次登录跨普通续期保持稳定，独立登录使用不同标识。 */
  loginId: string
  /** 签发时间戳（秒）。 */
  iat: number
  /** 过期时间戳（秒）。 */
  exp: number
}

/** 签发 JWT 的返回结果。 */
export interface SignedJwtResult {
  token: string
  expiresAt: string
}

/** 使用 Node 原生 scrypt 对密码进行加盐哈希，格式为 scrypt$N$r$p$saltHex$hashHex。 */
export function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SALT_BYTES)
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (error, derived) => {
      if (error) {
        reject(error)
        return
      }
      resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`)
    })
  })
}

/** 校验明文密码与存储的 scrypt 哈希是否匹配；格式异常或参数非法返回 false。 */
export function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return Promise.resolve(false)
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N <= 0 || r <= 0 || p <= 0) {
    return Promise.resolve(false)
  }
  const salt = Buffer.from(parts[4]!, 'hex')
  const expected = Buffer.from(parts[5]!, 'hex')
  if (salt.length === 0 || expected.length === 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    crypto.scrypt(password, salt, expected.length, { N, r, p }, (error, derived) => {
      if (error || derived.length !== expected.length) {
        resolve(false)
        return
      }
      resolve(crypto.timingSafeEqual(derived, expected))
    })
  })
}

/**
 * 派生实例级稳定 HS256 JWT 签名密钥。
 * 存在持久化 gatewayToken 时由 gatewayToken + instanceId 确定性派生，重启后密钥不变；
 * 未配置 Token 的内存测试服务器退回随机进程密钥。
 */
export function deriveJwtSecret(gatewayToken: string | undefined, instanceId: string): Buffer {
  if (gatewayToken && gatewayToken.trim()) {
    return crypto
      .createHmac('sha256', gatewayToken.trim())
      .update(`keiko-rbac-jwt-v1:${instanceId}`)
      .digest()
  }
  return crypto.randomBytes(32)
}

/** 签发标准三段式 HS256 JWT。同一用户在同一秒发起的不同登录也具有独立凭据。 */
export function signJwt(
  input: { sub: string; ver: number; loginId?: string },
  secret: Buffer,
  ttlSeconds: number,
  nowMs: number = Date.now(),
): SignedJwtResult {
  const iat = Math.floor(nowMs / 1000)
  const exp = iat + Math.max(60, Math.floor(ttlSeconds))
  const payloadSegment = Buffer.from(
    JSON.stringify({ sub: input.sub, ver: input.ver, iat, exp, jti: crypto.randomUUID(),
      ...(input.loginId ? { sid: input.loginId } : {}) }),
  ).toString('base64url')
  const signingInput = `${JWT_HEADER_SEGMENT}.${payloadSegment}`
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url')
  return {
    token: `${signingInput}.${signature}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  }
}

/** 校验标准 HS256 JWT 的结构、算法、签名与有效期；不合法或过期返回 null。 */
export function verifyJwt(token: string, secret: Buffer, nowMs: number = Date.now()): VerifiedJwtPayload | null {
  const segments = token.split('.')
  if (segments.length !== 3) return null
  const [headerSegment, payloadSegment, signatureSegment] = segments
  if (!headerSegment || !payloadSegment || !signatureSegment) return null
  if (!/^[A-Za-z0-9_-]+$/.test(headerSegment) || !/^[A-Za-z0-9_-]+$/.test(payloadSegment) || !/^[A-Za-z0-9_-]+$/.test(signatureSegment)) {
    return null
  }

  let header: unknown
  try {
    header = JSON.parse(Buffer.from(headerSegment, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!header || typeof header !== 'object' || (header as { alg?: unknown }).alg !== 'HS256') {
    return null
  }

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${headerSegment}.${payloadSegment}`)
    .digest()
  const actualSig = Buffer.from(signatureSegment, 'base64url')
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null
  }

  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  if (
    typeof record.sub !== 'string' ||
    !record.sub ||
    typeof record.ver !== 'number' ||
    !Number.isSafeInteger(record.ver) ||
    record.ver < 1 ||
    typeof record.iat !== 'number' ||
    !Number.isSafeInteger(record.iat) ||
    typeof record.exp !== 'number' ||
    !Number.isSafeInteger(record.exp)
  ) {
    return null
  }
  const nowSec = Math.floor(nowMs / 1000)
  if (record.exp <= nowSec) return null
  const { sub, ver, iat, exp, sid, jti } = record
  // 旧凭据仍可登录。带 jti 的凭据以其作为登录标识，更早的凭据使用已验签的原始声明。
  const loginId = typeof sid === 'string' && sid ? sid : typeof jti === 'string' && jti ? jti
    : crypto.createHash('sha256').update(JSON.stringify([sub, ver, iat, exp])).digest('base64url')
  return { sub, ver, iat, exp, loginId }
}
