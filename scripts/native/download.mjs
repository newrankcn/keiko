import { setTimeout as delay } from 'node:timers/promises';
import { checkInterrupted, interruptionSignal } from '../release/common.mjs';

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 2_000;

class HttpStatusError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

/** 判定可重试的瞬时 HTTP 状态码（含 GitHub Releases 签名重定向偶发返回的 618）。 */
function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || status === 618 || (status >= 500 && status <= 599);
}

/** 下载完整官方归档；限时覆盖响应体，对瞬时网络与可重试状态码指数退避重试，用户中断直接终止，失败保留底层网络原因供排查。 */
export async function downloadArchive(
  url,
  timeoutMs,
  label,
  { maxAttempts = DEFAULT_MAX_ATTEMPTS, baseDelayMs = DEFAULT_BASE_DELAY_MS } = {},
) {
  const attempts = Math.max(1, maxAttempts);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    checkInterrupted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([timeout, interruptionSignal]);
    const attemptInfo = attempt === 1 ? '' : `attempt ${attempt}/${attempts}, `;
    console.log(`Downloading ${url} (${attemptInfo}timeout ${timeoutMs / 1000}s)`);
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* 忽略取消响应体时的次生异常 */ }
        throw new HttpStatusError(response.status);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      checkInterrupted();
      return bytes;
    } catch (error) {
      checkInterrupted();
      const reason = timeout.aborted ? `timeout after ${timeoutMs / 1000}s` : describeError(error);
      const retryable = error instanceof HttpStatusError ? isRetryableHttpStatus(error.status) : true;
      if (retryable && attempt < attempts) {
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        console.warn(`${label} download attempt ${attempt}/${attempts} failed (${reason}); retrying in ${delayMs / 1000}s`);
        try {
          await delay(delayMs, undefined, { signal: interruptionSignal });
        } catch {
          checkInterrupted();
        }
        checkInterrupted();
        continue;
      }
      throw new Error(`${label} download failed: ${reason}; ${url}; check HTTP(S)_PROXY / NO_PROXY and KEIKO_NODE_DOWNLOAD_TIMEOUT_MS`, { cause: error });
    }
  }
}

/** 展开 fetch 的 cause 与并行连接错误，避免日志仅剩无诊断价值的 fetch failed。 */
function describeError(error) {
  const details = [error.code, error.message];
  if (error.cause) details.push(describeError(error.cause));
  if (error instanceof AggregateError) details.push(...error.errors.map(describeError));
  return [...new Set(details.filter(Boolean))].join('; ');
}
