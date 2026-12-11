'use strict';

/* 在样式加载前确定主题，避免深色界面先闪一帧浅色背景。
   独立文件是为了让页面启用严格 CSP（不允许内联脚本）。 */
(function () {
  try {
    var savedTheme = localStorage.getItem('netdeck-theme') || localStorage.getItem('ipop-theme');
    if (savedTheme === 'light' || savedTheme === 'dark') {
      document.documentElement.setAttribute('data-theme', savedTheme);
    }
  } catch (e) { /* localStorage 不可用时沿用默认主题 */ }
  try {
    if (window.ipopDesktop && window.ipopDesktop.isDesktop) {
      document.documentElement.classList.add('desktop-app');
    }
  } catch (e) { /* 预览模式没有桌面桥接 */ }
})();
