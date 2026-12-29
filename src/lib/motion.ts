/** 跨屏时 CSS 尺寸可能不变。每次离开当前像素密度，都要改为监听新密度。 */
export function watchPixelRatio(onChange: () => void): () => void {
  let ratio = window.devicePixelRatio;
  let query = window.matchMedia(`(resolution: ${ratio}dppx)`);
  const check = () => {
    if (document.hidden || ratio === window.devicePixelRatio) return;
    ratio = window.devicePixelRatio;
    query.removeEventListener("change", check);
    query = window.matchMedia(`(resolution: ${ratio}dppx)`);
    query.addEventListener("change", check);
    onChange();
  };
  query.addEventListener("change", check);
  // Chromium 仅改变缩放因子时可能既不触发 resize，也不派发媒体查询事件。
  let timer = 0;
  const syncVisibility = () => {
    window.clearInterval(timer);
    if (document.hidden) return;
    check();
    timer = window.setInterval(check, 250);
  };
  syncVisibility();
  document.addEventListener("visibilitychange", syncVisibility);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", syncVisibility);
    query.removeEventListener("change", check);
  };
}
