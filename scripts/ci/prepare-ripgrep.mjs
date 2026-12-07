import fs from 'node:fs';
import path from 'node:path';
import { copyRipgrep, loadRipgrep } from '../native/ripgrep.mjs';

const { GITHUB_OUTPUT, RUNNER_TEMP } = process.env;
if (!GITHUB_OUTPUT || !RUNNER_TEMP) throw new Error('请在 GitHub Actions 中准备测试用 ripgrep。');

// 复用服务包的归档、摘要校验与资源布局，仅在 runner 临时目录装配测试用 rg。
const work = fs.mkdtempSync(path.resolve(RUNNER_TEMP, 'keiko-ripgrep-'));
const resource = await loadRipgrep(`${process.platform}-${process.arch}`, work, 60_000);
const app = path.join(work, 'app');
copyRipgrep(resource, app);
fs.appendFileSync(GITHUB_OUTPUT, `path=${path.join(app, 'native-tools/ripgrep', resource.binary)}\n`);
