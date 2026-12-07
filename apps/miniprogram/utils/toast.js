/**
 * 顶部提示：统一代替 wx.showToast，3 秒后自动消失。
 */
function show(page, message, type) {
  if (!page || !message) return;
  if (page._toastTimer) clearTimeout(page._toastTimer);
  page.setData({
    toastMessage: message,
    toastType: type === 'success' ? 'success' : 'error',
  });
  page._toastTimer = setTimeout(function () {
    page._toastTimer = null;
    page.setData({ toastMessage: '' });
  }, 3000);
}

module.exports = { show: show };
