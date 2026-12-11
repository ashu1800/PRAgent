import { useId, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { OpenAiCompat, ProviderConfig } from "@/types/ipc";
import { useI18n } from "@/lib/i18n";

const FIELD_CLASS = "block w-full min-w-0 rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 text-[12px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";
const LABEL_CLASS = "block space-y-1.5 text-[11.5px] font-medium text-tx-secondary";

export interface ProviderAdvancedConfig {
  headers: Array<{ name: string; value: string }>;
  authHeader?: boolean;
  compat?: OpenAiCompat;
}

export function validProviderHeaders(headers: ProviderAdvancedConfig["headers"]) {
  return headers.every(({ name, value }) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name.trim()) && Boolean(value.trim()) && !/[\r\n\0]/.test(value)) &&
    new Set(headers.map(({ name }) => name.trim().toLowerCase())).size === headers.length;
}

export function providerHeadersObject(headers: ProviderAdvancedConfig["headers"]) {
  if (headers.length) return Object.fromEntries(headers.map(({ name, value }) => [name.trim(), value]));
}

export function readProviderAdvancedConfig(config: ProviderConfig): ProviderAdvancedConfig {
  return {
    headers: Object.entries(config.headers ?? {}).map(([name, value]) => ({ name, value })),
    authHeader: config.authHeader,
    compat: config.compat ? { ...config.compat } : undefined,
  };
}

export function ProviderAdvancedFields({ value, onChange }: {
  value: ProviderAdvancedConfig;
  onChange: (value: ProviderAdvancedConfig) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const compat = value.compat ?? {};
  const setCompat = (patch: Partial<OpenAiCompat>) => {
    const nextCompat = { ...compat, ...patch };
    if (Object.values(nextCompat).every((item) => item === undefined || item === "")) {
      onChange({ ...value, compat: undefined });
    } else {
      onChange({ ...value, compat: nextCompat });
    }
  };

  return (
    <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface/40 px-3 py-2.5">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded(!expanded)}
        className="group flex w-full cursor-pointer items-center gap-2 rounded text-left text-[12px] font-medium text-tx-secondary focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span aria-hidden="true" className="text-tx-muted transition-transform group-aria-expanded:rotate-90">›</span>
        {t("models.advancedSettings")}
      </button>
      <div id={panelId} hidden={!expanded} className="mt-3 space-y-4 border-t border-bd-subtle pt-3">
        <section className="space-y-2.5">
          <div>
            <h3 className="text-[11.5px] font-medium text-tx-primary">{t("models.customHeaders")}</h3>
            <p className="mt-0.5 text-[10.5px] text-tx-muted">{t("models.customHeadersHint")}</p>
          </div>
          <div className="space-y-2">
            {value.headers.map(({ name, value: headerValue }, index) => (
              <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_32px] items-end gap-2">
                <label className={LABEL_CLASS}>
                  <span>{t("models.headerName")}</span>
                  <input className={FIELD_CLASS} value={name} aria-label={`${t("models.headerName")} ${index + 1}`} onChange={(event) => {
                    const headers = [...value.headers];
                    headers[index] = { ...headers[index]!, name: event.target.value };
                    onChange({ ...value, headers });
                  }} />
                </label>
                <label className={LABEL_CLASS}>
                  <span>{t("models.headerValue")}</span>
                  <input className={FIELD_CLASS} value={headerValue} aria-label={`${t("models.headerValue")} ${index + 1}`} onChange={(event) => {
                    const headers = [...value.headers];
                    headers[index] = { ...headers[index]!, value: event.target.value };
                    onChange({ ...value, headers });
                  }} />
                </label>
                <button type="button" aria-label={t("models.removeHeader", { index: index + 1 })} onClick={() => {
                  onChange({ ...value, headers: value.headers.filter((_, row) => row !== index) });
                }} className="mb-0.5 inline-flex size-8 items-center justify-center rounded-lg text-tx-muted hover:bg-danger-bg hover:text-danger focus-visible:outline-2 focus-visible:outline-accent">
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
          <button type="button" onClick={() => {
            onChange({ ...value, headers: [...value.headers, { name: "", value: "" }] });
          }} className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent">
            <Plus className="size-3" aria-hidden="true" />
            {t("models.addHeader")}
          </button>
        </section>

        <section className="space-y-3 border-t border-bd-subtle pt-3">
          <label className="flex items-center justify-between gap-3 text-[11.5px] text-tx-primary">
            <span>{t("models.authHeader")}</span>
            <select className={`${FIELD_CLASS} max-w-[220px]`} value={value.authHeader === undefined ? "default" : value.authHeader ? "on" : "off"} onChange={(event) => {
              const next = event.target.value === "default" ? undefined : event.target.value === "on";
              onChange({ ...value, authHeader: next });
            }}>
              <option value="default">{t("models.authHeaderDefault")}</option>
              <option value="on">{t("models.authHeaderEnabled")}</option>
              <option value="off">{t("models.authHeaderDisabled")}</option>
            </select>
          </label>
          {([
            ["maxTokensField", "models.maxTokensField", "max_tokens", "max_completion_tokens"],
          ] as const).map(([key, labelKey, firstValue, secondValue]) => (
            <label key={key} className="flex items-center justify-between gap-3 text-[11.5px] text-tx-primary">
              <span>{t(labelKey)}</span>
              <select className={`${FIELD_CLASS} max-w-[220px]`} value={compat[key] ?? "default"} onChange={(event) => {
                setCompat({ [key]: event.target.value === "default" ? undefined : event.target.value });
              }}>
                <option value="default">{t("models.compatDefault")}</option>
                <option value={firstValue}>{firstValue}</option>
                <option value={secondValue}>{secondValue}</option>
              </select>
            </label>
          ))}
          <div className="grid gap-2 sm:grid-cols-2">
            {([
              ["supportsStore", "models.supportsStore"],
              ["supportsDeveloperRole", "models.supportsDeveloperRole"],
              ["supportsReasoningEffort", "models.supportsReasoningEffort"],
              ["supportsUsageInStreaming", "models.supportsUsageInStreaming"],
              ["requiresToolResultName", "models.requiresToolResultName"],
            ] as const).map(([key, labelKey]) => (
              <label key={key} className="flex min-w-0 items-center gap-2 text-[11px] text-tx-secondary">
                <select className={`${FIELD_CLASS} max-w-[112px]`} aria-label={t(labelKey)} value={compat[key] === undefined ? "default" : compat[key] ? "on" : "off"} onChange={(event) => {
                  const next = event.target.value === "default" ? undefined : event.target.value === "on";
                  setCompat({ [key]: next });
                }}>
                  <option value="default">{t("models.compatDefault")}</option>
                  <option value="on">{t("models.compatEnabled")}</option>
                  <option value="off">{t("models.compatDisabled")}</option>
                </select>
                <span>{t(labelKey)}</span>
              </label>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={LABEL_CLASS}>
              <span>{t("models.cacheTtl")}</span>
              <input className={FIELD_CLASS} value={compat.cacheTtl ?? ""} placeholder={t("models.compatEmptyHint")} onChange={(event) => setCompat({ cacheTtl: event.target.value || undefined })} />
            </label>
            <label className={LABEL_CLASS}>
              <span>{t("models.promptCacheRetention")}</span>
              <input className={FIELD_CLASS} value={compat.promptCacheRetention ?? ""} placeholder={t("models.compatEmptyHint")} onChange={(event) => setCompat({ promptCacheRetention: event.target.value || undefined })} />
            </label>
          </div>
        </section>
      </div>
    </div>
  );
}
