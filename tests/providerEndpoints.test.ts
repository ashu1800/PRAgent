import assert from "node:assert/strict";
import test from "node:test";
import { providerEndpoints, providerErrorKey } from "../src/lib/providerEndpoints.ts";

const base = "https://example.invalid";
test("目录和生成端点按四种协议拼接，复用已有的 Anthropic 版本段", () => {
  assert.equal(providerEndpoints(` ${base}/v1/// `, "openai-completions")?.generation, `${base}/v1/chat/completions`);
  assert.equal(providerEndpoints(`${base}/v1`, "openai-responses")?.generation, `${base}/v1/responses`);
  assert.deepEqual(providerEndpoints(base, "anthropic-messages"), {
    generation: `${base}/v1/messages`, catalog: `${base}/v1/models`, repeatedPath: false,
  });
  assert.deepEqual(providerEndpoints(`${base}/v1`, "anthropic-messages"), {
    generation: `${base}/v1/messages`, catalog: `${base}/v1/models`, repeatedPath: false,
  });
  assert.equal(providerEndpoints(base, "google-generative-ai", "models/example")?.generation, `${base}/models/example:streamGenerateContent?alt=sse`);
});

test("拒绝凭据及查询参数，错误映射不回显原文", () => {
  for (const url of ["file:///tmp", "https://test@example.invalid", `${base}?key=example`, `${base}#anchor`, "invalid"]) {
    assert.equal(providerEndpoints(url, "openai-completions"), null);
  }
  for (const [status, key] of [[401, "Auth"], [403, "Auth"], [404, "Path"], [429, "Limit"], [503, "Server"]]) {
    assert.equal(providerErrorKey(new Error(`HTTP ${status} private detail`)), `models.check${key}`);
  }
  assert.equal(providerErrorKey("catalog route changed"), "models.catalogRouteChanged");
  assert.equal(providerErrorKey("catalog key unavailable"), "models.checkAuth");
  assert.equal(providerErrorKey("Unexpected model catalog response"), "models.checkFormat");
  assert.equal(providerErrorKey("timed out"), "models.checkTimeout");
  assert.equal(providerErrorKey("unknown private detail"), "models.checkNetwork");
});
