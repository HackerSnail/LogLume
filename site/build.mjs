import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, 'dist');
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const file of ['index.html', 'styles.css', 'site.js', 'favicon.png']) {
  await cp(join(root, file), join(dist, file));
}

const repository = process.env.GITHUB_REPOSITORY || 'HackerSnail/LogLume';
const releaseUrl = `https://github.com/${repository}/releases/latest`;
const giteeReleaseUrl = 'https://gitee.com/hackerSnail/log-lume/releases';
const payload = `window.LOG_LUME_SITE = ${JSON.stringify({
  repository,
  releaseUrl,
  githubReleaseUrl: releaseUrl,
  giteeReleaseUrl,
  version: process.env.GITHUB_REF_NAME || 'development',
})};\n`;
await writeFile(join(dist, 'site-config.js'), payload, 'utf8');
console.log(`Built marketing site in ${dist}`);
