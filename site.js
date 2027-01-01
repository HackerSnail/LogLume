const config = window.LOG_LUME_SITE || {};
const releaseUrl = config.releaseUrl || 'https://gitee.com/hackerSnail/log-lume/releases/latest';
document.querySelectorAll('[data-release-link]').forEach((link) => {
  link.href = releaseUrl;
});
