import type { ApiProtocol } from "../types/ipc.ts";

export function validProviderBaseUrl(raw: string) {
  const base = raw.trim();
  if (!/^https?:\/\/[^/]/i.test(base) || /[?#\s\\]/.test(base)) return false;
  try {
    const url = new URL(base);
    return Boolean(url.hostname && !url.username && !url.password);
  } catch {
    return false;
  }
}

// 与 Rust 的四个流式适配器、probe_models_endpoint 保持一致。不要把 URL 中的凭据回显到预览。
export function providerEndpoints(raw: string, protocol: ApiProtocol, firstModel?: string) {
  if (!validProviderBaseUrl(raw)) return null;
  const base = raw.trim().replace(/\/+$/, "");
  const model = firstModel?.trim().replace(/^models\//, "") || "{model}";
  const version = protocol === "anthropic-messages" && !base.endsWith("/v1") ? "/v1" : "";
  const suffix = {
    "openai-completions": "/chat/completions",
    "openai-responses": "/responses",
    "anthropic-messages": `${version}/messages`,
    "google-generative-ai": `/models/${model}:streamGenerateContent?alt=sse`,
  }[protocol];
  return {
    catalog: `${base}${version}/models`,
    generation: base + suffix,
    repeatedPath: /\/(chat\/completions|responses|v1\/messages|models)$/i.test(base),
  };
}

// 不展示原始网络异常：自定义网关的响应可能含有密钥、请求参数或内部地址。
export function providerErrorKey(error: unknown) {
  const message = String(error);
  if (message.includes("catalog route changed")) return "models.catalogRouteChanged";
  if (message.includes("catalog key unavailable")) return "models.checkAuth";
  const status = Number(message.match(/\bHTTP\s+(\d{3})\b/i)?.[1]);
  if (status === 401 || status === 403) return "models.checkAuth";
  if (status === 404 || status === 405) return "models.checkPath";
  if (status === 429) return "models.checkLimit";
  if (status >= 500) return "models.checkServer";
  if (/timeout|timed out/i.test(message)) return "models.checkTimeout";
  if (/json|model list|models response|model catalog response/i.test(message)) return "models.checkFormat";
  return "models.checkNetwork";
}
