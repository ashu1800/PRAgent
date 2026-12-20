import { useLayoutEffect, useRef } from "react";
import { Fingerprint, LoaderCircle } from "lucide-react";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { useConfigStore } from "@/stores/useConfigStore";
import type { ModelFingerprint, ResolvedModel } from "@/types/ipc";
import { Tooltip } from "@/components/ui/Tooltip";

const errorKeys: Record<string, I18nKey> = {
  busy: "fingerprint.error.busy",
  config: "fingerprint.error.config",
  reference: "fingerprint.error.reference",
  provider: "fingerprint.error.provider",
  retryExhausted: "fingerprint.error.retryExhausted",
  sample: "fingerprint.error.sample",
  timeout: "fingerprint.error.timeout",
  save: "fingerprint.error.save",
};

function describe(result: ModelFingerprint, t: ReturnType<typeof useI18n>["t"]) {
  const summary = result.grade
    ? t(`fingerprint.${result.grade}`)
    : t(result.targetRank === null ? "fingerprint.unknown" : "fingerprint.uncertain");
  const closest = t("fingerprint.closest", { model: result.closest });
  const stats = [
    result.confidence !== null && t("fingerprint.confidence", { percent: Math.floor(result.confidence * 100) }),
    result.targetRank !== null && t("fingerprint.rank", { rank: result.targetRank }),
  ].filter(Boolean).join(" · ");
  return { summary, closest, stats };
}

function FingerprintDetails({ result }: { result: ModelFingerprint }) {
  const { t, locale } = useI18n();
  const reference = useConfigStore((s) => s.fingerprintReference?.builtAt);
  const { summary, closest, stats } = describe(result, t);
  return (
    <div className="space-y-1">
      <p className="font-medium">{summary} · {new Date(result.testedAt).toLocaleString(locale)}</p>
      <p>{t("fingerprint.declared", { model: result.modelId })}</p>
      <p>{closest}</p>
      {result.matchKind && <p>{t("fingerprint.match", { kind: t(`fingerprint.match.${result.matchKind}`) })}</p>}
      {stats && <p className="tabular-nums">{stats}</p>}
      {reference && result.referenceVersion !== reference && (
        <p className="text-warning">{t(result.referenceVersion ? "fingerprint.outdated" : "fingerprint.unversioned")}</p>
      )}
      <p className="text-tx-secondary">{t("fingerprint.tip")}</p>
    </div>
  );
}

export function ModelFingerprintBadge({ result, disabled }: { result: ModelFingerprint; disabled: boolean }) {
  const { t } = useI18n();
  if (!result.grade) return null;
  return (
    <Tooltip disabled={disabled} content={<FingerprintDetails result={result} />}>
      <span className="pragent-model-grade whitespace-nowrap rounded-md px-1.5 text-[11px] leading-[18px] font-medium tabular-nums" data-grade={result.grade} title="">
        {result.badgeVersion ?? t(`fingerprint.${result.grade}`)}
      </span>
    </Tooltip>
  );
}

export function ModelFingerprintButton({ model, name, result, disabled, onStart }: {
  model: ResolvedModel;
  name: string;
  result?: ModelFingerprint;
  disabled: boolean;
  onStart: () => void;
}) {
  const { t } = useI18n();
  const action = t("fingerprint.test", { model: name });

  const test = async () => {
    onStart();
    try {
      const report = await useConfigStore.getState().testModelFingerprint(model);
      const { summary, closest, stats } = describe(report, t);
      appToast.info(`${name} · ${report.badgeVersion ?? summary}`, {
        message: [closest, stats].filter(Boolean).join(" · "), durationMs: 6000,
      });
    } catch (err) {
      const key = errorKeys[err instanceof Error ? err.message : String(err)];
      appToast.error(t("fingerprint.failed"), { message: key && t(key) });
    }
  };

  return (
    <Tooltip disabled={disabled} content={
      <div className="space-y-1">
        <p className="font-medium">{action}</p>
        {result && <FingerprintDetails result={result} />}
        <p className="text-tx-secondary">{t("fingerprint.cost")}</p>
      </div>
    }>
      <button
        type="button"
        role="menuitem"
        aria-label={action}
        disabled={disabled}
        onClick={() => void test()}
        className="pragent-model-test inline-flex size-[32px] cursor-pointer items-center justify-center justify-self-center rounded-lg text-tx-secondary transition-colors focus-visible:outline-2 focus-visible:outline-accent"
      >
        <Fingerprint size={16} aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

export function ModelFingerprintDialog() {
  const { t } = useI18n();
  const test = useConfigStore((s) => s.fingerprintTest);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const active = test !== null;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // showModal 将其余界面设为 inert；窗口快捷键和 Escape 仍需在捕获阶段拦截。
    const block = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const events = ["keydown", "keyup", "mousedown", "contextmenu", "wheel"];
    for (const event of events) window.addEventListener(event, block, { capture: true, passive: false });
    dialog.showModal();
    return () => {
      for (const event of events) window.removeEventListener(event, block, true);
      dialog.close();
    };
  }, [active]);

  if (!test) return null;
  const { progress } = test;
  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby="fingerprint-title"
      aria-describedby="fingerprint-tip"
      onCancel={(event) => event.preventDefault()}
      className="m-auto w-[min(360px,90vw)] cursor-wait rounded-2xl border border-bd-strong bg-elevated p-5 text-tx-primary shadow-xl backdrop:bg-black/40"
    >
      <div className="flex items-center gap-2.5">
        <LoaderCircle size={18} className="shrink-0 text-accent motion-safe:animate-spin" aria-hidden="true" />
        <h2 id="fingerprint-title" className="text-sm font-semibold">{t("fingerprint.title")}</h2>
      </div>
      <p className="mt-3 truncate text-[13px] font-medium">{test.name}</p>
      <div role="status" className="mt-1 space-y-1 text-xs text-tx-secondary tabular-nums">
        <p>{!progress ? t("fingerprint.loading") : progress.completed === 3
          ? t("fingerprint.analyzing") : t("fingerprint.collecting", { count: progress.completed })}</p>
        {progress?.retries.map((retry, index) => retry && (
          <p key={index} className="text-warning">
            {t(retry.waitSeconds ? "fingerprint.retryWait" : "fingerprint.retrying", {
              sample: index + 1, attempt: retry.attempt, seconds: retry.waitSeconds,
            })}
          </p>
        ))}
      </div>
      <p id="fingerprint-tip" className="mt-4 border-t border-bd-subtle pt-3 text-xs text-tx-secondary">{t("fingerprint.tip")}</p>
    </dialog>
  );
}
