import { checkInterrupted, interruptionSignal } from '../release/common.mjs';

/** 下载完整官方归档；限时覆盖响应体，用户中断直接终止，失败保留底层网络原因供排查。 */
export async function downloadArchive(url, timeoutMs, label) {
  checkInterrupted();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([timeout, interruptionSignal]);
  console.log(`Downloading ${url} (timeout ${timeoutMs / 1000}s)`);
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    checkInterrupted();
    return bytes;
  } catch (error) {
    checkInterrupted();
    const reason = timeout.aborted ? `timeout after ${timeoutMs / 1000}s` : describeError(error);
    throw new Error(`${label} download failed: ${reason}; ${url}; check HTTP(S)_PROXY / NO_PROXY and KEIKO_NODE_DOWNLOAD_TIMEOUT_MS`, { cause: error });
  }
}

/** 展开 fetch 的 cause 与并行连接错误，避免日志仅剩无诊断价值的 fetch failed。 */
function describeError(error) {
  const details = [error.code, error.message];
  if (error.cause) details.push(describeError(error.cause));
  if (error instanceof AggregateError) details.push(...error.errors.map(describeError));
  return [...new Set(details.filter(Boolean))].join('; ');
}
