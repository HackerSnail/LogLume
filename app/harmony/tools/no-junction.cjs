// Windows RedirectionGuard can block traversal of NTFS junctions created by
// non-elevated processes in the hvigor cache. When enabled by build.ps1, copy
// the bundled plugin directories instead and expose them as symlink-like to
// hvigorw's link check so no reparse point needs to be traversed.
const fs = require('node:fs');
const path = require('node:path');

const MARKER = '.lumelog-hvigor-real';
const origSymlinkSync = fs.symlinkSync;
const origLstatSync = fs.lstatSync;
const origReadlinkSync = fs.readlinkSync;
const cacheRoot = path.resolve(
  process.env.USERPROFILE || process.env.HOME || process.cwd(),
  '.hvigor', 'project_caches',
);

function isHvigorCachePath(value) {
  const resolved = path.resolve(String(value));
  return resolved === cacheRoot || resolved.startsWith(cacheRoot + path.sep);
}

function markerTarget(linkPath) {
  const marker = path.join(path.resolve(String(linkPath)), MARKER);
  if (!fs.existsSync(marker)) return null;
  try { return fs.readFileSync(marker, 'utf8'); } catch { return null; }
}

fs.symlinkSync = function (target, linkPath, type) {
  if (type === 'junction' && isHvigorCachePath(linkPath)) {
    fs.rmSync(linkPath, { recursive: true, force: true });
    fs.cpSync(target, linkPath, { recursive: true, force: true });
    fs.writeFileSync(path.join(linkPath, MARKER), String(target));
    return;
  }
  return origSymlinkSync.apply(this, arguments);
};

fs.lstatSync = function (p, ...rest) {
  const target = markerTarget(p);
  if (target) {
    return Object.assign(origLstatSync.call(this, target, ...rest), { isSymbolicLink: () => true });
  }
  return origLstatSync.call(this, p, ...rest);
};

fs.readlinkSync = function (p, ...rest) {
  const target = markerTarget(p);
  if (target) return target;
  return origReadlinkSync.call(this, p, ...rest);
};
