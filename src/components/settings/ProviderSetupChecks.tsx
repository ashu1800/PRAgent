import { useState } from "react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import type { ApiProtocol, ModelProbeReport, ProviderTestReport } from "@/types/ipc";

export const PROVIDER_TEMPLATES = [
  { id: "openai", name: "OpenAI", api: "openai-responses", url: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", url: "https://api.anthropic.com" },
  { id: "gemini", name: "Google Gemini", api: "google-generative-ai", url: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", url: "https://api.deepseek.com" },
  { id: "ollama", name: "Ollama", api: "openai-completions", url: "http://127.0.0.1:11434/v1" },
  { id: "lm-studio", name: "LM Studio", api: "openai-completions", url: "http://127.0.0.1:1234/v1" },
] as const satisfies ReadonlyArray<{ id: string; name: string; api: ApiProtocol; url: string }>;

export function validProviderBaseUrl(value: string) {
  try {
    const url = new URL(value.trim());
    return /^https?:\/\//i.test(value.trim()) && !url.username && !url.password && !/[?#]/.test(value);
  } catch {
    return false;
  }
}

const BUTTON = "shrink-0 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";
const PROVIDER_MESSAGES = {
  catalogAvailable: "models.catalogAvailable",
  authRejected: "models.catalogAuthRejected",
  invalidCatalog: "models.catalogInvalid",
  httpError: "models.catalogHttpError",
  unreachable: "models.catalogUnreachable",
  failed: "models.catalogFailed",
} as const;
const MODEL_MESSAGES = {
  passed: "models.probeModelPassed",
  timeout: "models.probeModelTimeout",
  noText: "models.probeModelNoText",
  requestFailed: "models.probeModelFailed",
} as const;

export function ProviderCatalogCheck({ providerId, baseUrl, protocol, apiKey }: {
  providerId: string;
  baseUrl: string;
  protocol: ApiProtocol;
  apiKey: string;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [report, setReport] = useState<ProviderTestReport | "failed" | null>(null);
  const check = async () => {
    setPending(true);
    setReport(null);
    try {
      setReport(await api.configTestProvider(providerId, baseUrl.trim(), protocol, apiKey.trim() || undefined));
    } catch {
      setReport("failed");
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="space-y-1.5 text-[12px] text-tx-secondary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="font-medium text-tx-primary">{t("models.catalogCheck")}</p>
          <p className="text-tx-muted">{t("models.catalogCheckHint")}</p>
        </div>
        <button type="button" className={BUTTON} disabled={pending || !validProviderBaseUrl(baseUrl)} onClick={() => void check()}>
          {t(pending ? "models.testingBtn" : "models.testBtn")}
        </button>
      </div>
      {report === "failed" ? <p role="status" className="text-danger">{t(PROVIDER_MESSAGES.failed)}</p> : report && (
        <p role="status" className={report.ok ? "text-success" : "text-danger"}>
          {t(PROVIDER_MESSAGES[report.outcome], { code: report.statusCode ?? "", count: report.modelCount ?? 0, ms: report.latencyMs })}
        </p>
      )}
    </div>
  );
}

export function ModelGenerationCheck({ models, probe, enabled, saved = false }: {
  models: Array<{ id: string; name?: string }>;
  probe: (id: string) => Promise<ModelProbeReport>;
  enabled: boolean;
  saved?: boolean;
}) {
  const { t } = useI18n();
  const [selection, setSelection] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ modelId: string; report: ModelProbeReport } | null>(null);
  const modelId = models.some((model) => model.id === selection) ? selection : models[0]?.id;
  const report = result?.modelId === modelId ? result?.report : null;

  const testModel = async () => {
    if (!modelId || pending || !enabled) return;
    setPending(true);
    setResult(null);
    try {
      setResult({ modelId, report: await probe(modelId) });
    } catch {
      setResult({ modelId, report: { outcome: "requestFailed", latencyMs: 0 } });
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="space-y-1.5 text-[12px] text-tx-secondary">
      <p className="font-medium text-tx-primary">{t("models.generationCheck")}</p>
      <p className="text-tx-muted">{t("models.probeModelHint")}</p>
      {!models.length ? <p className="text-tx-muted">{t("models.probeAddModel")}</p> : (
        <div className="flex items-center gap-2">
          <select aria-label={t(saved ? "models.probeModelSelect" : "models.probeDraftSelect")} disabled={pending || !enabled}
            value={modelId ?? ""} onChange={(event) => { setSelection(event.target.value); setResult(null); }}
            className="min-w-0 flex-1 rounded-lg border border-bd-strong bg-canvas px-2 py-1.5 text-tx-primary focus-visible:ring-2 focus-visible:ring-accent">
            {models.map((model) => <option key={model.id} value={model.id}>{model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id}</option>)}
          </select>
          <button type="button" disabled={!enabled || pending || !modelId} onClick={() => void testModel()} className={BUTTON}>
            {t(pending ? "models.testingBtn" : "models.probeModel")}
          </button>
        </div>
      )}
      {report && enabled && <p role="status" className={report.outcome === "passed" ? "text-success" : "text-danger"}>
        {t(MODEL_MESSAGES[report.outcome], { ms: report.latencyMs })}
      </p>}
    </div>
  );
}
