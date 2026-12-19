import React, { useEffect, useId, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, RotateCcw, Save } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import {
  pluginApi,
  type PluginConfigChangedEvent,
  type PluginConfigField,
  type PluginConfigScalar,
  type PluginConfigValues,
} from "@/lib/plugins";
import { Checkbox } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";

interface ConfigFormProps {
  pluginId: string;
  fields: PluginConfigField[];
}

interface FormValues {
  saved: PluginConfigValues;
  draft: PluginConfigValues;
}

// 保留数字编辑中的空串、小数点等中间状态，比较及提交时才转换。
function parseValue(field: PluginConfigField, raw: PluginConfigScalar) {
  if (field.type !== "number") return raw;
  return String(raw).trim() === "" ? NaN : Number(raw);
}

export const PluginConfigForm: React.FC<ConfigFormProps> = ({ pluginId, fields }) => {
  const { t } = useI18n();
  const prefix = useId();
  const [form, setForm] = useState<FormValues | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | "reset" | null>("load");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setBusy("load");
    setError("");
    pluginApi.configGet(pluginId).then((values) => {
      if (!cancelled) setForm({ saved: values, draft: values });
    }).catch((error) => {
      if (!cancelled) setError(t("plugins.config.loadFailed", { error: String(error) }));
    }).finally(() => {
      if (!cancelled) setBusy(null);
    });
    return () => { cancelled = true; };
  }, [pluginId, retry, t]);

  useEffect(() => {
    const listener = listen<PluginConfigChangedEvent>("plugin://config-changed", ({ payload }) => {
      if (payload.pluginId !== pluginId) return;
      setForm((prev) => {
        if (!prev) return prev;
        const draft = { ...payload.config };
        // 后端更新与正在编辑的字段可以并存，未编辑的字段跟随最新值。
        for (const field of fields) {
          const { key } = field;
          if (parseValue(field, prev.draft[key]) !== prev.saved[key]) draft[key] = prev.draft[key];
        }
        return { saved: payload.config, draft };
      });
    });
    return () => { void listener.then((unlisten) => unlisten()); };
  }, [fields, pluginId]);

  function validate(field: PluginConfigField, value: PluginConfigScalar) {
    if (field.type === "string") {
      const text = String(value);
      const length = [...text].length;
      const max = field.maxLength ?? 256;
      if (field.minLength !== undefined && length < field.minLength) {
        return t("plugins.config.errorMinLength", { min: field.minLength });
      }
      if (length > max) return t("plugins.config.errorMaxLength", { max });
      if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return t("plugins.config.errorSingleLine");
    } else if (field.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) return t("plugins.config.errorNumber");
      if (field.min !== undefined && value < field.min) return t("plugins.config.errorMin", { min: field.min });
      if (field.max !== undefined && value > field.max) return t("plugins.config.errorMax", { max: field.max });
    }
  }

  const patch: PluginConfigValues = {};
  const errors = new Map<string, string>();
  if (form) {
    for (const field of fields) {
      const value = parseValue(field, form.draft[field.key]);
      if (value === form.saved[field.key]) continue;
      patch[field.key] = value;
      const issue = validate(field, value);
      if (issue) errors.set(field.key, issue);
    }
  }
  const hasChanges = Object.keys(patch).length > 0;

  function edit(key: string, value: PluginConfigScalar) {
    setForm((prev) => prev && { ...prev, draft: { ...prev.draft, [key]: value } });
    setError("");
    setNotice("");
  }

  async function submit(action: "save" | "reset") {
    if (busy || (action === "save" && !hasChanges)) return;
    setError("");
    setNotice("");
    if (action === "save" && errors.size) {
      setShowErrors(true);
      return;
    }
    setBusy(action);
    try {
      const values = await pluginApi.configSet(pluginId, action === "save" ? { patch } : { reset: true });
      setForm({ saved: values, draft: values });
      setShowErrors(false);
      setNotice(t(action === "save" ? "plugins.config.saved" : "plugins.config.resetDone"));
    } catch (error) {
      setError(t(action === "save" ? "plugins.config.saveFailed" : "plugins.config.resetFailed", { error: String(error) }));
    } finally {
      setBusy(null);
    }
  }

  function renderField(field: PluginConfigField, value: PluginConfigScalar) {
    const { key, title, type } = field;
    const id = `${prefix}-${key}`;
    const issue = showErrors && errors.get(key);
    const descriptionId = field.description && `${id}-description`;
    const errorId = issue && `${id}-error`;
    const controlClass = `pragent-input w-full px-2.5 py-1.5 text-[12px] text-tx-primary ${issue ? "border-danger" : ""}`;
    return (
      <div key={key} className="min-w-0 space-y-1.5 break-words text-[12px] text-tx-primary">
        {type === "boolean" ? (
          <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
            <Checkbox checked={value === true} onChange={(checked) => edit(key, checked)} disabled={!!busy} ariaLabel={title} />
            <span>{title}</span>
          </label>
        ) : (
          <label htmlFor={id} className="block font-medium">{title}</label>
        )}
        {field.description && <p id={descriptionId} className="leading-relaxed text-tx-secondary">{field.description}</p>}
        {type === "enum" && (
          <Select id={id} value={String(value)} onChange={(next) => edit(key, next)} ariaLabel={title} disabled={!!busy} className={controlClass}>
            {field.options.map((option) => <option key={option} value={option}>{option}</option>)}
          </Select>
        )}
        {(type === "string" || type === "number") && (
          <input
            id={id}
            type="text"
            inputMode={type === "number" ? "decimal" : "text"}
            value={String(value)}
            onChange={(event) => edit(key, event.currentTarget.value)}
            disabled={!!busy}
            aria-invalid={issue ? true : undefined}
            aria-describedby={[descriptionId, errorId].filter(Boolean).join(" ") || undefined}
            autoComplete="off"
            spellCheck={false}
            className={controlClass}
          />
        )}
        {issue && <p id={`${id}-error`} role="alert" className="leading-relaxed text-danger">{issue}</p>}
      </div>
    );
  }

  return (
    <section aria-label={t("plugins.config.title")} aria-busy={!!busy} className="pragent-extension-card pragent-extension-editor space-y-4">
      <h2 className="text-[15px] font-semibold text-tx-primary">{t("plugins.config.title")}</h2>
      {busy === "load" && (
        <div role="status" className="flex items-center gap-2 text-[12px] text-tx-secondary">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {t("plugins.config.loading")}
        </div>
      )}
      {error && (
        <div role="alert" className="pragent-extension-notice">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="break-words">{error}</span>
          {!form && (
            <button type="button" onClick={() => setRetry((n) => n + 1)} className="inline-flex items-center gap-1.5 cursor-pointer">
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t("plugins.config.retry")}
            </button>
          )}
        </div>
      )}
      {form && (
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit("save"); }}>
          <div className="space-y-3.5">{fields.map((field) => renderField(field, form.draft[field.key]))}</div>
          {notice && (
            <div role="status" className="pragent-extension-notice">
              <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{notice}</span>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={!!busy || !hasChanges}
              className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {busy === "save" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Save className="h-3.5 w-3.5" aria-hidden="true" />}
              {t(busy === "save" ? "plugins.config.saving" : "plugins.config.save")}
            </button>
            <button
              type="button"
              onClick={() => void submit("reset")}
              disabled={!!busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-3 py-1.5 text-[12px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {busy === "reset" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
              {t(busy === "reset" ? "plugins.config.resetting" : "plugins.config.reset")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
