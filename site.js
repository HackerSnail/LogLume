const config = window.LOG_LUME_SITE || {};
const releaseUrl = config.releaseUrl || 'https://github.com/HackerSnail/LogLume/releases/latest';
document.querySelectorAll('[data-release-link]').forEach((link) => {
  link.href = releaseUrl;
});
