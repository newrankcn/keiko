import { execFileSync } from 'node:child_process';

/** 只读返回归档内清单并核对文件归属；多余、缺失或重复文件会报错，不解包或执行目标程序。 */
export function readPayloadArchive(archive) {
  const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
  const entries = execFileSync('tar', ['-tf', archive], options)
    .split(/\r?\n/).filter(Boolean);
  // 先过滤目录项，避免根目录 ./ 去掉前缀后变成空文件名并被误报为多余文件。
  const actual = entries.filter((name) => name !== '.' && !name.endsWith('/'))
    .map((name) => name.replace(/^\.\//, ''));
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, './native-manifest.json'], options));
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('原生产物归档缺少有效文件清单');
  }
  const expected = new Set(['native-manifest.json', ...manifest.files.map((file) => file.path)]);
  const actualSet = new Set(actual);
  const unexpected = actual.filter((name) => !expected.has(name));
  const missing = [...expected].filter((name) => !actualSet.has(name));
  if (expected.size !== manifest.files.length + 1 || actualSet.size !== actual.length ||
    actual.length !== expected.size || unexpected.length || missing.length) {
    throw new Error('原生产物归档文件与清单不一致' +
      (unexpected.length ? `；多余文件：${unexpected.slice(0, 3).join(', ')}` : '') +
      (missing.length ? `；缺少文件：${missing.slice(0, 3).join(', ')}` : ''));
  }
  return manifest;
}
