import { flushSync } from "react-dom";
import { isMotionReduced } from "./motion";

type Scene = "theme" | "main" | "home" | "image";
let current: { skip: () => void; updated: Promise<void> } | undefined;

export function skipViewTransition() {
  current?.skip();
}

/** 焦点跳转只等 DOM 提交，不等快照动画结束。 */
export function afterViewUpdate(action: () => void) {
  if (current) void current.updated.then(action, action);
  else action();
}

/**
 * 浏览器在旧快照之后才回调。取消、降级和重复操作都只能提交一次。
 * 有新输入时立即撤掉覆盖在真实界面上方的快照，让鼠标和键盘继续操作。
 */
export function transitionView(
  scene: Scene,
  update: () => void,
  source?: HTMLElement
) {
  // 主题只更新 CSS 变量，不捕获整页快照；直接应用避免全页栅格化掉帧。
  if (scene === "theme") {
    update();
    return;
  }

  skipViewTransition();
  if (typeof document === "undefined" || typeof document.startViewTransition !== "function" ||
    document.hidden || isMotionReduced()) {
    update();
    return;
  }

  const root = document.documentElement;
  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    // 旧快照淡出时，新画布必须是可直接命中的 DOM。图片共享转场另有成对的名称。
    root.removeAttribute("data-view-capture");
    update();
  };
  root.dataset.viewTransition = scene;
  if (scene !== "image") root.setAttribute("data-view-capture", "");
  source?.setAttribute("data-shared-image", "");
  let transition: ViewTransition;
  try {
    transition = document.startViewTransition(() => flushSync(commit));
  } catch {
    source?.removeAttribute("data-shared-image");
    delete root.dataset.viewTransition;
    commit();
    return;
  }

  const events = new AbortController();
  const cleanup = () => {
    events.abort();
    if (current?.skip !== skip) return;
    current = undefined;
    source?.removeAttribute("data-shared-image");
    delete root.dataset.viewTransition;
    commit();
  };
  function skip() {
    transition.skipTransition();
    cleanup();
  }
  current = { skip, updated: transition.updateCallbackDone };
  for (const event of ["pointerdown", "keydown", "wheel", "visibilitychange"]) {
    document.addEventListener(event, skip, { capture: true, passive: true, signal: events.signal });
  }
  // skipTransition 和重复命名会拒绝 ready，但不应丢失业务操作。
  void transition.ready.catch(() => {});
  void transition.finished.then(cleanup, cleanup);
  // 仅撤销还在等旧快照的这一次请求。正常提交导致的 effect 清理不打断动画。
  return () => {
    if (!committed && current?.skip === skip) skip();
  };
}

export function openSharedImage(trigger: HTMLButtonElement, open: () => void) {
  const image = trigger.querySelector("img");
  if (image?.naturalWidth) transitionView("image", open, image);
  else open();
}
