// 手动更新：node scripts/update-model-capabilities.mjs。构建和应用运行时均不访问 models.dev。
// 数据许可见 src-tauri/third-party/models.dev-LICENSE。
import { writeFile } from "node:fs/promises";

const response = await fetch("https://models.dev/api.json");
if (!response.ok) throw new Error(`models.dev: HTTP ${response.status}`);
const providers = await response.json();
const order = ["minimal", "low", "medium", "high", "xhigh", "max"];
const votes = new Map();
const official = new Map();

for (const [provider, { models }] of Object.entries(providers)) {
  for (const model of Object.values(models)) {
    const { input, output } = model.modalities;
    if (!input.includes("text") || !output.includes("text")) continue;
    const id = model.id.split("/").pop().toLowerCase();
    // 不让路由别名（auto、custom 等）或特定平台的标签污染通用型号。
    if (!/[-0-9]/.test(id) || /[:@]/.test(id)) continue;

    const effort = model.reasoning_options?.find((option) => option.type === "effort");
    let levels = order.filter((level) => effort?.values.includes(level));
    // 只有推理声明或 token 预算、没有离散档位时，沿用应用的预设。
    if (model.reasoning && !levels.length) {
      levels = /^(grok-(3-mini|4|code)|gemini-3-pro)/.test(id)
        ? ["low", "high"] : ["low", "medium", "high"];
    }
    // 已下线型号的第三方记录可能缺失视觉能力，例如 https://developers.openai.com/api/docs/models/o1 。
    const image = input.includes("image") || ["o1", "mistral-small-3.1", "phi-4-multimodal-instruct"].includes(id);
    const key = JSON.stringify({ image, levels });
    if (!votes.has(id)) votes.set(id, new Map());
    const counts = votes.get(id);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (model.canonical_model_id?.startsWith(`${provider}/`)) official.set(id, key);
  }
}

// 同一型号优先取原厂声明。没有原厂记录时选最常见的整组能力，不合并不同网关的档位。
const groups = new Map();
for (const id of [...votes.keys()].sort()) {
  const counts = votes.get(id);
  const key = official.get(id) ?? [...counts.keys()].sort().reduce((best, next) =>
    counts.get(next) > counts.get(best) ? next : best
  );
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(id);
}
const profiles = [...groups].map(([key, ids]) => ({ ...JSON.parse(key), ids }));
await writeFile(new URL("../src/lib/modelCapabilities.json", import.meta.url), JSON.stringify(profiles, null, 2) + "\n");
console.log(`已更新 ${votes.size} 个对话模型 ID，来自 ${Object.keys(providers).length} 个提供商目录。`);
