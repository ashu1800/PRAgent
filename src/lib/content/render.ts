import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { Element, Root } from "hast";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import { defaultUrlTransform, type Components } from "react-markdown";
import { isLocalFileHref, parseFileHrefPath } from "../filePresentation.ts";

export const inlineImage = /^(?:data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]|blob:|asset:|https:\/\/asset\.localhost\/)/i;

function markdownUrlTransform(url: string, key: string, node: Element): string {
  if (key === "src" && node.tagName === "img" &&
      (inlineImage.test(url) || /^(?:file:\/\/|[a-z]:(?:[\\/]|%5C))/i.test(url))) {
    return url;
  }
  if (key === "href" && isLocalFileHref(url)) {
    const path = parseFileHrefPath(url);
    if (/^file:\/\//i.test(url) || !path.includes(":") || /^[a-z]:[\\/]/i.test(path)) {
      return url;
    }
  }
  return defaultUrlTransform(url);
}

// 与 react-markdown 的 post 保持一致。主线程对本地结果和跨线程结果使用同一 URL 白名单。
function filterUrls(node: Element | Root) {
  if (node.type === "element") {
    for (const key of Object.keys(node.properties)) {
      const tags = urlAttributes[key];
      if (tags === null || (Array.isArray(tags) && tags.includes(node.tagName))) {
        node.properties[key] = markdownUrlTransform(String(node.properties[key] || ""), key, node);
      }
    }
  }
  for (const child of node.children) {
    if (child.type === "element") filterUrls(child);
  }
}

export function renderMarkdownNode(node: Element | Root, components: Components) {
  filterUrls(node);
  return toJsxRuntime(node, {
    Fragment, jsx, jsxs, components, passNode: true, passKeys: true, ignoreInvalidStyle: true,
  });
}
