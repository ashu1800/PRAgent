import type { ApiProtocol } from "@/types/ipc";

export type ProviderIconKey =
  | "claude"
  | "anthropic"
  | "openai"
  | "gemini"
  | "gemma"
  | "google"
  | "googlecloud"
  | "vertexai"
  | "deepseek"
  | "zhipu"
  | "zai"
  | "qwen"
  | "bailian"
  | "alibabacloud"
  | "kimi"
  | "moonshot"
  | "minimax"
  | "mistral"
  | "grok"
  | "xai"
  | "doubao"
  | "volcengine"
  | "bytedance"
  | "hunyuan"
  | "yuanbao"
  | "tencentcloud"
  | "wenxin"
  | "baiducloud"
  | "stepfun"
  | "yi"
  | "baichuan"
  | "spark"
  | "sensenova"
  | "internlm"
  | "longcat"
  | "xiaomimimo"
  | "meta"
  | "cohere"
  | "perplexity"
  | "nvidia"
  | "bedrock"
  | "azure"
  | "azureai"
  | "siliconcloud"
  | "openrouter"
  | "groq"
  | "together"
  | "fireworks"
  | "novita"
  | "cerebras"
  | "sambanova"
  | "huggingface"
  | "modelscope"
  | "cloudflare"
  | "workersai"
  | "github"
  | "githubcopilot"
  | "ollama"
  | "lmstudio"
  | "vllm"
  | "xinference"
  | "poe"
  | "aihubmix"
  | "ai302"
  | "newapi"
  | "sub2api"
  | "ppio"
  | "qiniu"
  | "burncloud"
  | "cometapi"
  | "deepinfra"
  | "leptonai"
  | "hyperbolic"
  | "anyscale"
  | "upstage"
  | "venice"
  | "dify"
  | "fastgpt"
  | "vercel";

export interface ProviderIconInput {
  id?: string;
  name?: string;
  provider?: string;
  baseUrl?: string;
  api?: ApiProtocol;
}

const MODEL_VENDOR_RULES: ReadonlyArray<[RegExp, ProviderIconKey]> = [
  // First-party frontier & open-weight model families
  [/\bclaude\b|claude-|sonnet|haiku|opus/i, "claude"],
  [/\bgpt[-_ ]?\d|\bo[134](?:-mini|-pro|-preview)?\b|\bcodex\b|\bchatgpt\b|\bsora\b/i, "openai"],
  [/\bgemini\b|gemini-/i, "gemini"],
  [/\bgemma\b|gemma[-_ ]?\d/i, "gemma"],
  [/\bdeepseek\b|deepseek[-_]/i, "deepseek"],
  [/\bglm\b|glm[-_ ]?\d|chatglm|codegeex/i, "zhipu"],
  [/\bqwen\b|qwen[-_ ]?\d|qwq|qvq|tongyi/i, "qwen"],
  [/\bkimi\b|kimi[-_ ]|moonshot/i, "kimi"],
  [/\bminimax\b|minimax[-_]|abab\d/i, "minimax"],
  [/\bmistral\b|mixtral|codestral|pixtral|devstral|magistral|ministral/i, "mistral"],
  [/\bgrok\b|grok[-_ ]?\d/i, "grok"],
  [/\bdoubao\b|seed[-_ ]?(thinking|\d)/i, "doubao"],
  [/\bhunyuan\b/i, "hunyuan"],
  [/\byuanbao\b/i, "yuanbao"],
  [/\bernie\b|wenxin/i, "wenxin"],
  [/\bstep[-_ ]?\d|stepfun/i, "stepfun"],
  [/\byi[-_ ]?(lightning|large|medium|vision|coder|\d)|\bzeroone\b|01\.ai/i, "yi"],
  [/\bbaichuan\b|baichuan\d/i, "baichuan"],
  [/\bspark\b|sparkdesk/i, "spark"],
  [/\bsensenova\b|sensechat/i, "sensenova"],
  [/\binternlm\b/i, "internlm"],
  [/\blongcat\b/i, "longcat"],
  [/\bmimo\b|xiaomi[-_ ]?mimo/i, "xiaomimimo"],
  [/\bllama[-_ ]?\d|\bllama\b|meta-llama/i, "meta"],
  [/\bcommand[-_ ]?(r|a)\b|\baya\b/i, "cohere"],
  [/\bsonar\b|\bpplx\b/i, "perplexity"],
  [/\bnemotron\b/i, "nvidia"],
  [/\bamazon\.nova|nova[-_ ]?(pro|lite|micro|premier)/i, "bedrock"],
];

const PROVIDER_HOST_RULES: ReadonlyArray<[RegExp, ProviderIconKey]> = [
  [/anthropic\.com|\banthropic\b/i, "claude"],
  [/openai\.com|\bopenai\b/i, "openai"],
  [/generativelanguage\.googleapis\.com|\bgoogle[-_ ]?ai\b|\bgemini\b/i, "gemini"],
  [/aiplatform\.googleapis\.com|\bvertex\b/i, "vertexai"],
  [/cloud\.google\.com|\bgooglecloud\b/i, "googlecloud"],
  [/\bgoogle\b/i, "google"],
  [/deepseek\.com|\bdeepseek\b/i, "deepseek"],
  [/bigmodel\.cn|zhipuai|\bzhipu\b/i, "zhipu"],
  [/api\.z\.ai|\bzai\b|\bz\.ai\b/i, "zai"],
  [/dashscope|bailian/i, "bailian"],
  [/alibabacloud|aliyun|\balibaba\b/i, "alibabacloud"],
  [/moonshot\.cn|moonshot\.ai|\bmoonshot\b/i, "kimi"],
  [/minimaxi?\.(com|io)|\bminimax\b/i, "minimax"],
  [/mistral\.ai|\bmistral\b/i, "mistral"],
  [/\bx\.ai\b|\bxai\b/i, "xai"],
  [/volces\.com|volcengine/i, "volcengine"],
  [/bytedance/i, "bytedance"],
  [/hunyuan|tencentcloud/i, "tencentcloud"],
  [/qianfan|baidubce|\bbaidu\b/i, "baiducloud"],
  [/stepfun\.com|\bstepfun\b/i, "stepfun"],
  [/lingyiwanwu|01\.ai|\bzeroone\b/i, "yi"],
  [/baichuan-ai|\bbaichuan\b/i, "baichuan"],
  [/xfyun|iflytek/i, "spark"],
  [/sensetime|sensenova/i, "sensenova"],
  [/siliconflow|\bsiliconcloud\b/i, "siliconcloud"],
  [/openrouter\.ai|\bopenrouter\b/i, "openrouter"],
  [/groq\.com|\bgroq\b/i, "groq"],
  [/together\.(xyz|ai)|\btogether\b/i, "together"],
  [/fireworks\.ai|\bfireworks\b/i, "fireworks"],
  [/novita\.ai|\bnovita\b/i, "novita"],
  [/cerebras\.ai|\bcerebras\b/i, "cerebras"],
  [/sambanova\.ai|\bsambanova\b/i, "sambanova"],
  [/huggingface\.co|\bhuggingface\b/i, "huggingface"],
  [/modelscope\.cn|\bmodelscope\b/i, "modelscope"],
  [/cloudflare\.com|\bcloudflare\b/i, "cloudflare"],
  [/workers\.dev|\bworkersai\b/i, "workersai"],
  [/models\.inference\.ai\.azure|openai\.azure|\bazureai\b/i, "azureai"],
  [/\bazure\b/i, "azure"],
  [/amazonaws\.com|\bbedrock\b/i, "bedrock"],
  [/cohere\.(com|ai)|\bcohere\b/i, "cohere"],
  [/perplexity\.ai|\bperplexity\b/i, "perplexity"],
  [/integrate\.api\.nvidia|\bnvidia\b/i, "nvidia"],
  [/copilot/i, "githubcopilot"],
  [/models\.github\.ai|\bgithub\b/i, "github"],
  [/11434|\bollama\b/i, "ollama"],
  [/1234|\blmstudio\b/i, "lmstudio"],
  [/\bvllm\b/i, "vllm"],
  [/\bxinference\b/i, "xinference"],
  [/poe\.com|\bpoe\b/i, "poe"],
  [/aihubmix/i, "aihubmix"],
  [/302\.ai|ai302/i, "ai302"],
  [/new-?api|\bnewapi\b/i, "newapi"],
  [/sub2api/i, "sub2api"],
  [/ppinfra|\bppio\b/i, "ppio"],
  [/qiniu/i, "qiniu"],
  [/burncloud/i, "burncloud"],
  [/cometapi/i, "cometapi"],
  [/deepinfra/i, "deepinfra"],
  [/lepton\.ai|\bleptonai\b/i, "leptonai"],
  [/hyperbolic/i, "hyperbolic"],
  [/anyscale/i, "anyscale"],
  [/upstage\.ai|\bupstage\b/i, "upstage"],
  [/venice\.ai|\bvenice\b/i, "venice"],
  [/\bdify\b/i, "dify"],
  [/\bfastgpt\b/i, "fastgpt"],
  [/sdk\.vercel\.ai|\bvercel\b/i, "vercel"],
  [/longcat/i, "longcat"],
  [/xiaomimimo|xiaomi/i, "xiaomimimo"],
];

/**
 * Resolves the authentic AI vendor/provider icon key from model metadata first
 * (so OpenRouter/relays still display GLM, DeepSeek, Claude, GPT, Qwen, etc.),
 * then provider ID / baseUrl host, and finally API protocol fallback.
 */
export function resolveProviderIconKey(input: ProviderIconInput): ProviderIconKey | null {
  const modelHay = `${input.id ?? ""} ${input.name ?? ""}`.trim();
  if (modelHay) {
    for (const [pattern, key] of MODEL_VENDOR_RULES) {
      if (pattern.test(modelHay)) return key;
    }
  }

  const providerHay = `${input.provider ?? ""} ${input.baseUrl ?? ""}`.trim();
  if (providerHay) {
    for (const [pattern, key] of PROVIDER_HOST_RULES) {
      if (pattern.test(providerHay)) return key;
    }
  }

  switch (input.api) {
    case "anthropic-messages":
      return "claude";
    case "google-generative-ai":
      return "gemini";
    case "openai-responses":
      return "openai";
    default:
      return null;
  }
}
