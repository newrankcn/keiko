import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { repo, assertPowerShellInstallerBytes, withReleaseLock, main, checkInterrupted } from './common.mjs';

/** 安装脚本独立导出到 release/，不读取服务版本记录、不联网；只原子替换下载根的两个通用入口。 */
export function exportDistributionInstallers() {
  const output = path.join(repo, 'release');
  fs.mkdirSync(output, { recursive: true });
  for (const name of ['install.sh', 'install.ps1']) {
    checkInterrupted();
    const source = path.join(repo, 'scripts/distribution', name);
    const bytes = fs.readFileSync(source);
    if (name.endsWith('.ps1')) assertPowerShellInstallerBytes(bytes, source);
    const destination = path.join(output, name);
    const temporary = path.join(output, `.installer-${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: name.endsWith('.sh') ? 0o755 : 0o644 });
      fs.renameSync(temporary, destination);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main('release:installers', async () => {
    if (process.argv.length !== 2) throw new Error('用法：pnpm release:installers；只导出独立新格式安装脚本，不构建或上传');
    await withReleaseLock(async () => exportDistributionInstallers());
  });
}
