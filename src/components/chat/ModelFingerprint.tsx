import { useId } from "react";
import { Fingerprint } from "lucide-react";
import { translate, useI18n, type I18nKey } from "@/lib/i18n";
import { modelKeyProfile, PROTOCOL_OPTIONS } from "@/components/settings/providerConfig";
import { useAppStore } from "@/stores/useAppStore";
import { appToast } from "@/lib/toast";
import { useConfigStore } from "@/stores/useConfigStore";
import type { FingerprintProgress, ModelFingerprint, ResolvedModel } from "@/types/ipc";
import { Tooltip } from "@/components/ui/Tooltip";

const errorKeys: Record<string, I18nKey> = {
  busy: "fingerprint.error.busy",
  config: "fingerprint.error.config",
  reference: "fingerprint.error.reference",
  provider: "fingerprint.error.provider",
  missingKey: "fingerprint.error.missingKey",
  routeChanged: "fingerprint.error.routeChanged",
  modelUnavailable: "fingerprint.error.modelUnavailable",
  endpoint: "fingerprint.error.endpoint",
  badRequest: "fingerprint.error.badRequest",
  auth: "fingerprint.error.auth",
  quota: "fingerprint.error.quota",
  rateLimited: "fingerprint.error.rateLimited",
  outputLimit: "fingerprint.error.outputLimit",
  notModel: "fingerprint.error.notModel",
  analysis: "fingerprint.error.analysis",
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

export function TestingFingerprint({ size = 20 }: { size?: number }) {
  const gradient = useId();
  return (
    <Fingerprint size={size} strokeWidth={2.3} stroke={`url(#${gradient})`} aria-hidden="true" className="pragent-fingerprint-live shrink-0">
      <defs>
        <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="3" y1="5" x2="21" y2="19">
          <stop offset="0" stopColor="var(--fp-cyan)" />
          <stop offset="0.33" stopColor="var(--fp-blue)" />
          <stop offset="0.67" stopColor="var(--fp-violet)" />
          <stop offset="1" stopColor="var(--fp-pink)" />
        </linearGradient>
      </defs>
    </Fingerprint>
  );
}

function TestProgress({ progress }: { progress: FingerprintProgress | null }) {
  const { t } = useI18n();
  return (
    <div role="status" className="space-y-1 tabular-nums">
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
  );
}

export function ModelFingerprintButton({ model, name, result, disabled }: {
  model: ResolvedModel;
  name: string;
  result?: ModelFingerprint;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const task = useConfigStore(({ fingerprintTest }) => {
    if (!fingerprintTest) return null;
    return fingerprintTest.provider === model.provider && fingerprintTest.modelId === model.id
      ? fingerprintTest : "busy";
  });
  const provider = useConfigStore((s) => s.bundle?.modelsConfig.providers[model.provider]);
  const profiles = provider?.apiKeys ?? [];
  const profile = profiles.length > 1 ? modelKeyProfile(profiles, provider?.models.find((m) => m.id === model.id)?.apiKeyId) : undefined;
  const route = profile && `${profile.name?.trim() || t("models.numberedKey", { index: profiles.indexOf(profile) + 1 })} · ${PROTOCOL_OPTIONS.find((p) => p.value === model.api)?.label ?? model.api}`;
  const current = task !== null && task !== "busy";
  const action = current ? `${t("fingerprint.title")} · ${name}` : t("fingerprint.test", { model: name });

  const test = async () => {
    if (task) return;
    // 菜单可能已卸载，按任务完成时的界面语言生成整条通知。
    const resultText: typeof t = (key, vars) => translate(useAppStore.getState().locale, key, vars);
    try {
      const report = await useConfigStore.getState().testModelFingerprint(model);
      const { summary, closest, stats } = describe(report, resultText);
      appToast.success(resultText("fingerprint.completed"), {
        message: [`${name} · ${report.badgeVersion ?? summary}`, closest, stats].filter(Boolean).join("\n"),
        placement: "top-right", durationMs: 5000,
      });
    } catch (err) {
      const key = errorKeys[err instanceof Error ? err.message : String(err)];
      appToast.error(resultText("fingerprint.failed"), {
        message: [name, route, resultText(key ?? "fingerprint.error.unknown")].filter(Boolean).join("\n"),
        placement: "top-right", durationMs: 5000,
      });
    }
  };

  return (
    <Tooltip disabled={disabled} content={
      <div className="space-y-1">
        <p className="font-medium">{action}</p>
        {route && <p className="text-tx-secondary">{route}</p>}
        {current ? <TestProgress progress={task.progress} /> : (
          <>
            {result && <FingerprintDetails result={result} />}
            <p className="text-tx-secondary">{t(task ? "fingerprint.error.busy" : "fingerprint.cost")}</p>
          </>
        )}
      </div>
    }>
      <button
        type="button"
        role="menuitem"
        aria-label={action}
        aria-busy={current ? true : undefined}
        aria-disabled={task ? true : undefined}
        disabled={disabled}
        onClick={() => void test()}
        className="pragent-model-test inline-flex size-[32px] cursor-pointer items-center justify-center justify-self-center rounded-lg text-tx-secondary transition-colors focus-visible:outline-2 focus-visible:outline-accent"
      >
        {current ? <TestingFingerprint /> : <Fingerprint size={16} aria-hidden="true" />}
      </button>
    </Tooltip>
  );
}
