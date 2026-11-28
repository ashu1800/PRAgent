import React, { useId } from "react";
import { Cpu } from "lucide-react";
import {
  resolveProviderIconKey,
  type ProviderIconInput,
  type ProviderIconKey,
} from "@/lib/providerBrand";

import claudeSvg from "@lobehub/icons-static-svg/icons/claude-color.svg?raw";
import anthropicSvg from "@lobehub/icons-static-svg/icons/anthropic.svg?raw";
import openaiSvg from "@lobehub/icons-static-svg/icons/openai.svg?raw";
import geminiSvg from "@lobehub/icons-static-svg/icons/gemini-color.svg?raw";
import gemmaSvg from "@lobehub/icons-static-svg/icons/gemma-color.svg?raw";
import googleSvg from "@lobehub/icons-static-svg/icons/google-color.svg?raw";
import googlecloudSvg from "@lobehub/icons-static-svg/icons/googlecloud-color.svg?raw";
import vertexaiSvg from "@lobehub/icons-static-svg/icons/vertexai-color.svg?raw";
import deepseekSvg from "@lobehub/icons-static-svg/icons/deepseek-color.svg?raw";
import zhipuSvg from "@lobehub/icons-static-svg/icons/zhipu-color.svg?raw";
import zaiSvg from "@lobehub/icons-static-svg/icons/zai.svg?raw";
import qwenSvg from "@lobehub/icons-static-svg/icons/qwen-color.svg?raw";
import bailianSvg from "@lobehub/icons-static-svg/icons/bailian-color.svg?raw";
import alibabacloudSvg from "@lobehub/icons-static-svg/icons/alibabacloud-color.svg?raw";
import kimiSvg from "@lobehub/icons-static-svg/icons/kimi-color.svg?raw";
import moonshotSvg from "@lobehub/icons-static-svg/icons/moonshot.svg?raw";
import minimaxSvg from "@lobehub/icons-static-svg/icons/minimax-color.svg?raw";
import mistralSvg from "@lobehub/icons-static-svg/icons/mistral-color.svg?raw";
import grokSvg from "@lobehub/icons-static-svg/icons/grok.svg?raw";
import xaiSvg from "@lobehub/icons-static-svg/icons/xai.svg?raw";
import doubaoSvg from "@lobehub/icons-static-svg/icons/doubao-color.svg?raw";
import volcengineSvg from "@lobehub/icons-static-svg/icons/volcengine-color.svg?raw";
import bytedanceSvg from "@lobehub/icons-static-svg/icons/bytedance-color.svg?raw";
import hunyuanSvg from "@lobehub/icons-static-svg/icons/hunyuan-color.svg?raw";
import yuanbaoSvg from "@lobehub/icons-static-svg/icons/yuanbao-color.svg?raw";
import tencentcloudSvg from "@lobehub/icons-static-svg/icons/tencentcloud-color.svg?raw";
import wenxinSvg from "@lobehub/icons-static-svg/icons/wenxin-color.svg?raw";
import baiducloudSvg from "@lobehub/icons-static-svg/icons/baiducloud-color.svg?raw";
import stepfunSvg from "@lobehub/icons-static-svg/icons/stepfun-color.svg?raw";
import yiSvg from "@lobehub/icons-static-svg/icons/yi-color.svg?raw";
import baichuanSvg from "@lobehub/icons-static-svg/icons/baichuan-color.svg?raw";
import sparkSvg from "@lobehub/icons-static-svg/icons/spark-color.svg?raw";
import sensenovaSvg from "@lobehub/icons-static-svg/icons/sensenova-color.svg?raw";
import internlmSvg from "@lobehub/icons-static-svg/icons/internlm-color.svg?raw";
import longcatSvg from "@lobehub/icons-static-svg/icons/longcat-color.svg?raw";
import xiaomimimoSvg from "@lobehub/icons-static-svg/icons/xiaomimimo.svg?raw";
import metaSvg from "@lobehub/icons-static-svg/icons/meta-color.svg?raw";
import cohereSvg from "@lobehub/icons-static-svg/icons/cohere-color.svg?raw";
import perplexitySvg from "@lobehub/icons-static-svg/icons/perplexity-color.svg?raw";
import nvidiaSvg from "@lobehub/icons-static-svg/icons/nvidia-color.svg?raw";
import bedrockSvg from "@lobehub/icons-static-svg/icons/bedrock-color.svg?raw";
import azureSvg from "@lobehub/icons-static-svg/icons/azure-color.svg?raw";
import azureaiSvg from "@lobehub/icons-static-svg/icons/azureai-color.svg?raw";
import siliconcloudSvg from "@lobehub/icons-static-svg/icons/siliconcloud-color.svg?raw";
import openrouterSvg from "@lobehub/icons-static-svg/icons/openrouter-color.svg?raw";
import groqSvg from "@lobehub/icons-static-svg/icons/groq.svg?raw";
import togetherSvg from "@lobehub/icons-static-svg/icons/together-color.svg?raw";
import fireworksSvg from "@lobehub/icons-static-svg/icons/fireworks-color.svg?raw";
import novitaSvg from "@lobehub/icons-static-svg/icons/novita-color.svg?raw";
import cerebrasSvg from "@lobehub/icons-static-svg/icons/cerebras-color.svg?raw";
import sambanovaSvg from "@lobehub/icons-static-svg/icons/sambanova-color.svg?raw";
import huggingfaceSvg from "@lobehub/icons-static-svg/icons/huggingface-color.svg?raw";
import modelscopeSvg from "@lobehub/icons-static-svg/icons/modelscope-color.svg?raw";
import cloudflareSvg from "@lobehub/icons-static-svg/icons/cloudflare-color.svg?raw";
import workersaiSvg from "@lobehub/icons-static-svg/icons/workersai-color.svg?raw";
import githubSvg from "@lobehub/icons-static-svg/icons/github.svg?raw";
import githubcopilotSvg from "@lobehub/icons-static-svg/icons/githubcopilot.svg?raw";
import ollamaSvg from "@lobehub/icons-static-svg/icons/ollama.svg?raw";
import lmstudioSvg from "@lobehub/icons-static-svg/icons/lmstudio.svg?raw";
import vllmSvg from "@lobehub/icons-static-svg/icons/vllm-color.svg?raw";
import xinferenceSvg from "@lobehub/icons-static-svg/icons/xinference-color.svg?raw";
import poeSvg from "@lobehub/icons-static-svg/icons/poe-color.svg?raw";
import aihubmixSvg from "@lobehub/icons-static-svg/icons/aihubmix-color.svg?raw";
import ai302Svg from "@lobehub/icons-static-svg/icons/ai302-color.svg?raw";
import newapiSvg from "@lobehub/icons-static-svg/icons/newapi-color.svg?raw";
import sub2apiSvg from "@lobehub/icons-static-svg/icons/sub2api-color.svg?raw";
import ppioSvg from "@lobehub/icons-static-svg/icons/ppio-color.svg?raw";
import qiniuSvg from "@lobehub/icons-static-svg/icons/qiniu-color.svg?raw";
import burncloudSvg from "@lobehub/icons-static-svg/icons/burncloud-color.svg?raw";
import cometapiSvg from "@lobehub/icons-static-svg/icons/cometapi-color.svg?raw";
import deepinfraSvg from "@lobehub/icons-static-svg/icons/deepinfra-color.svg?raw";
import leptonaiSvg from "@lobehub/icons-static-svg/icons/leptonai-color.svg?raw";
import hyperbolicSvg from "@lobehub/icons-static-svg/icons/hyperbolic-color.svg?raw";
import anyscaleSvg from "@lobehub/icons-static-svg/icons/anyscale-color.svg?raw";
import upstageSvg from "@lobehub/icons-static-svg/icons/upstage-color.svg?raw";
import veniceSvg from "@lobehub/icons-static-svg/icons/venice-color.svg?raw";
import difySvg from "@lobehub/icons-static-svg/icons/dify-color.svg?raw";
import fastgptSvg from "@lobehub/icons-static-svg/icons/fastgpt-color.svg?raw";
import vercelSvg from "@lobehub/icons-static-svg/icons/vercel.svg?raw";

const PROVIDER_SVG_MAP: Record<ProviderIconKey, string> = {
  claude: claudeSvg,
  anthropic: anthropicSvg,
  openai: openaiSvg,
  gemini: geminiSvg,
  gemma: gemmaSvg,
  google: googleSvg,
  googlecloud: googlecloudSvg,
  vertexai: vertexaiSvg,
  deepseek: deepseekSvg,
  zhipu: zhipuSvg,
  zai: zaiSvg,
  qwen: qwenSvg,
  bailian: bailianSvg,
  alibabacloud: alibabacloudSvg,
  kimi: kimiSvg,
  moonshot: moonshotSvg,
  minimax: minimaxSvg,
  mistral: mistralSvg,
  grok: grokSvg,
  xai: xaiSvg,
  doubao: doubaoSvg,
  volcengine: volcengineSvg,
  bytedance: bytedanceSvg,
  hunyuan: hunyuanSvg,
  yuanbao: yuanbaoSvg,
  tencentcloud: tencentcloudSvg,
  wenxin: wenxinSvg,
  baiducloud: baiducloudSvg,
  stepfun: stepfunSvg,
  yi: yiSvg,
  baichuan: baichuanSvg,
  spark: sparkSvg,
  sensenova: sensenovaSvg,
  internlm: internlmSvg,
  longcat: longcatSvg,
  xiaomimimo: xiaomimimoSvg,
  meta: metaSvg,
  cohere: cohereSvg,
  perplexity: perplexitySvg,
  nvidia: nvidiaSvg,
  bedrock: bedrockSvg,
  azure: azureSvg,
  azureai: azureaiSvg,
  siliconcloud: siliconcloudSvg,
  openrouter: openrouterSvg,
  groq: groqSvg,
  together: togetherSvg,
  fireworks: fireworksSvg,
  novita: novitaSvg,
  cerebras: cerebrasSvg,
  sambanova: sambanovaSvg,
  huggingface: huggingfaceSvg,
  modelscope: modelscopeSvg,
  cloudflare: cloudflareSvg,
  workersai: workersaiSvg,
  github: githubSvg,
  githubcopilot: githubcopilotSvg,
  ollama: ollamaSvg,
  lmstudio: lmstudioSvg,
  vllm: vllmSvg,
  xinference: xinferenceSvg,
  poe: poeSvg,
  aihubmix: aihubmixSvg,
  ai302: ai302Svg,
  newapi: newapiSvg,
  sub2api: sub2apiSvg,
  ppio: ppioSvg,
  qiniu: qiniuSvg,
  burncloud: burncloudSvg,
  cometapi: cometapiSvg,
  deepinfra: deepinfraSvg,
  leptonai: leptonaiSvg,
  hyperbolic: hyperbolicSvg,
  anyscale: anyscaleSvg,
  upstage: upstageSvg,
  venice: veniceSvg,
  dify: difySvg,
  fastgpt: fastgptSvg,
  vercel: vercelSvg,
};

interface ParsedSvg {
  viewBox: string;
  fill?: string;
  fillRule?: "nonzero" | "evenodd" | "inherit";
  body: string;
}

const parsedCache = new Map<ProviderIconKey, ParsedSvg>();

function parseRawSvg(key: ProviderIconKey): ParsedSvg {
  const cached = parsedCache.get(key);
  if (cached) return cached;

  const raw = PROVIDER_SVG_MAP[key];
  const openTagMatch = /<svg\b([^>]*)>/i.exec(raw);
  const attrs = openTagMatch?.[1] ?? "";
  const viewBox = /viewBox="([^"]+)"/i.exec(attrs)?.[1] ?? "0 0 24 24";
  const fill = /fill="([^"]+)"/i.exec(attrs)?.[1];
  const rawRule = /fill-rule="([^"]+)"/i.exec(attrs)?.[1];
  const fillRule =
    rawRule === "evenodd" || rawRule === "nonzero" ? rawRule : undefined;

  const innerStart = openTagMatch ? openTagMatch.index + openTagMatch[0].length : 0;
  const innerEnd = raw.lastIndexOf("</svg>");
  const inner = (innerEnd > innerStart ? raw.slice(innerStart, innerEnd) : raw)
    .replace(/<title>[\s\S]*?<\/title>/gi, "");

  const parsed: ParsedSvg = { viewBox, fill, fillRule, body: inner };
  parsedCache.set(key, parsed);
  return parsed;
}

function scopeSvgIds(body: string, prefix: string): string {
  const ids = new Set<string>();
  const idRe = /\bid="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = idRe.exec(body)) !== null) {
    ids.add(m[1]);
  }
  if (ids.size === 0) return body;

  let out = body;
  for (const id of ids) {
    const scoped = `${prefix}${id}`;
    out = out
      .split(`id="${id}"`)
      .join(`id="${scoped}"`)
      .split(`url(#${id})`)
      .join(`url(#${scoped})`)
      .split(`href="#${id}"`)
      .join(`href="#${scoped}"`);
  }
  return out;
}

interface ProviderIconProps {
  model: ProviderIconInput;
  size?: number;
  className?: string;
}

export const ProviderIcon: React.FC<ProviderIconProps> = ({
  model,
  size = 16,
  className = "",
}) => {
  const uid = useId().replace(/:/g, "");
  const key = resolveProviderIconKey(model);

  if (!key) {
    return (
      <Cpu
        width={size}
        height={size}
        className={`shrink-0 text-tx-tertiary ${className}`}
        aria-hidden="true"
      />
    );
  }

  const parsed = parseRawSvg(key);
  const scopedBody = scopeSvgIds(parsed.body, `picon-${uid}-`);

  return (
    <svg
      width={size}
      height={size}
      viewBox={parsed.viewBox}
      fill={parsed.fill ?? "currentColor"}
      fillRule={parsed.fillRule}
      className={`shrink-0 text-tx-primary ${className}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: scopedBody }}
    />
  );
};
