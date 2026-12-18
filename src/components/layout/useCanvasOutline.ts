import { useLayoutEffect, type RefObject } from "react";

const HALF_STROKE = 0.5;
const arc = (radius: number, sweep: 0 | 1, x: number, y: number) =>
  `A ${radius} ${radius} 0 0 ${sweep} ${x} ${y}`;

function traceTab(tab: HTMLElement | null, frame: DOMRect, top: number, minX: number, maxX: number) {
  if (!tab) return "";
  const box = tab.getBoundingClientRect();
  if (!box.height) return "";

  const strip = tab.closest(".pragent-tool-tabs")?.getBoundingClientRect();
  if (strip) {
    // 滚出工具栏可见区的标签不能把画布边框一起带到相邻控件下面。
    if (box.left < strip.left - HALF_STROKE || box.right > strip.right + HALF_STROKE) return "";
    minX = Math.max(minX, strip.left - frame.left);
    maxX = Math.min(maxX, strip.right - frame.left);
  }

  const left = box.left - frame.left + HALF_STROKE;
  const right = box.right - frame.left - HALF_STROKE;
  const crest = box.top - frame.top + HALF_STROKE;
  const radius = parseFloat(getComputedStyle(tab).borderTopLeftRadius) - HALF_STROKE;
  const shoulder = Math.min(radius + 1, left - minX, maxX - right, top - crest - radius);
  if (shoulder <= 0) return "";

  return `H ${left - shoulder} ${arc(shoulder, 0, left, top - shoulder)} V ${crest + radius}
    ${arc(radius, 1, left + radius, crest)} H ${right - radius} ${arc(radius, 1, right, crest + radius)}
    V ${top - shoulder} ${arc(shoulder, 0, right + shoulder, top)}`;
}

export function useCanvasOutline(canvasRef: RefObject<HTMLDivElement | null>, pathRef: RefObject<SVGPathElement | null>) {
  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const path = pathRef.current!;
    const svg = path.ownerSVGElement!;
    const shell = svg.parentElement!;
    const titlebar = shell.querySelector<HTMLElement>(".pragent-title-main")!;

    // 先将半透明主题边框合成在正文底色上，整条轮廓只画一次，不随背后的底色变化。
    const pixel = document.createElement("canvas");
    pixel.width = pixel.height = 1;
    const sample = pixel.getContext("2d")!;
    let lastColors = "";
    let activeTab: HTMLElement | null = null;
    function draw() {
      const tab = titlebar.querySelector<HTMLElement>(".pragent-main-tab[data-active]:not([data-dragging])");
      if (tab !== activeTab) {
        if (activeTab) resize.unobserve(activeTab);
        if (tab) resize.observe(tab);
        activeTab = tab;
      }

      const frame = svg.getBoundingClientRect();
      const box = canvas.getBoundingClientRect();
      const style = getComputedStyle(canvas);
      const left = box.left - frame.left + HALF_STROKE;
      const top = box.top - frame.top + HALF_STROKE;
      const right = box.right - frame.left - HALF_STROKE;
      const bottom = box.bottom - frame.top - HALF_STROKE;
      const radius = parseFloat(style.borderTopLeftRadius) - HALF_STROKE;
      const tabPath = traceTab(tab, frame, top, left + radius, right - radius);
      const outline = `M ${left} ${top + radius} ${arc(radius, 1, left + radius, top)} ${tabPath}
        H ${right - radius} ${arc(radius, 1, right, top + radius)} V ${bottom - radius}
        ${arc(radius, 1, right - radius, bottom)} H ${left + radius} ${arc(radius, 1, left, bottom - radius)} Z`;
      if (path.getAttribute("d") !== outline) path.setAttribute("d", outline);
      shell.toggleAttribute("data-canvas-tab-joined", Boolean(tabPath));

      const canvasColor = style.getPropertyValue("--ui-bg-canvas");
      const borderColor = style.getPropertyValue("--ui-border-strong");
      const colors = `${canvasColor}/${borderColor}`;
      if (colors !== lastColors) {
        sample.fillStyle = canvasColor;
        sample.fillRect(0, 0, 1, 1);
        sample.fillStyle = borderColor;
        sample.fillRect(0, 0, 1, 1);
        const [r, g, b] = sample.getImageData(0, 0, 1, 1).data;
        path.setAttribute("stroke", `rgb(${r} ${g} ${b})`);
        lastColors = colors;
      }
    }

    const resize = new ResizeObserver(draw);
    resize.observe(canvas);
    resize.observe(titlebar);
    const changes = new MutationObserver(draw);
    changes.observe(titlebar, {
      subtree: true,
      childList: true,
      attributeFilter: ["class", "style", "data-active", "data-dragging"],
    });
    changes.observe(document.documentElement, { attributeFilter: ["data-theme", "data-palette"] });
    titlebar.addEventListener("scroll", draw, { capture: true, passive: true });
    draw();
    return () => {
      resize.disconnect();
      changes.disconnect();
      titlebar.removeEventListener("scroll", draw, true);
    };
  }, [canvasRef, pathRef]);
}
