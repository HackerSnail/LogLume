import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const file of ['index.html', 'styles.css', 'site.js']) {
  await cp(join(root, file), join(dist, file));
}

const repository = process.env.GITHUB_REPOSITORY || 'HackerSnail/LogLume';
const giteeOwner = process.env.GITEE_OWNER || 'hackerSnail';
const giteeRepo = process.env.GITEE_REPO || 'log-lume';
const releaseUrl = `https://gitee.com/${giteeOwner}/${giteeRepo}/releases/latest`;
const payload = `window.LOG_LUME_SITE = ${JSON.stringify({
  repository,
  releaseUrl,
  version: process.env.GITHUB_REF_NAME || 'development',
})};\n`;
await writeFile(join(dist, 'site-config.js'), payload, 'utf8');
console.log(`Built marketing site in ${dist}`);
