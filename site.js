const config = window.LOG_LUME_SITE || {};
const githubReleaseUrl =
  config.githubReleaseUrl ||
  config.releaseUrl ||
  'https://github.com/HackerSnail/LogLume/releases/latest';
const giteeReleaseUrl =
  config.giteeReleaseUrl ||
  'https://gitee.com/hackerSnail/log-lume/releases';

document.querySelectorAll('[data-release-link], [data-github-download]').forEach((link) => {
  link.href = githubReleaseUrl;
});
document.querySelectorAll('[data-gitee-download]').forEach((link) => {
  link.href = giteeReleaseUrl;
});
