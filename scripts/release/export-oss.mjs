import { releaseRecord, readJson, withReleaseLock, main, timed } from './common.mjs';
import { exportServiceArtifacts } from './service-export.mjs';

/** 兼容导出入口只读取新格式固定记录，不构建、不上传，也不转换旧十二包记录。 */
await main('export:oss', () => timed('OSS 导出', async () => {
  if (process.argv.length !== 2) throw new Error('用法：pnpm release:export:oss；目标取自已完成的服务包装配记录');
  await withReleaseLock(() => exportServiceArtifacts(readJson(releaseRecord)));
}));
