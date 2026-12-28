import { Select } from "@/components/ui/Select";
import { useI18n } from "@/lib/i18n";
import type { ApiKeyConfig, ApiProtocol } from "@/types/ipc";
import { PROVIDER_DIALOG_SECONDARY } from "./ProviderDialog";
import { PROTOCOL_OPTIONS } from "./providerConfig";

interface ProviderKeyFieldsProps {
  profiles: ApiKeyConfig[];
  savedProfiles?: ApiKeyConfig[];
  drafts: Record<string, string>;
  onProfiles: (profiles: ApiKeyConfig[]) => void;
  onDrafts: (drafts: Record<string, string>) => void;
  onRemove?: (id: string) => void;
  onSaveKey?: (id: string, value: string | null) => void;
}

const FIELD = "w-full min-w-0 rounded-[10px] border border-bd-subtle bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";

export function ProviderKeyFields({ profiles, savedProfiles, drafts, onProfiles, onDrafts, onRemove, onSaveKey }: ProviderKeyFieldsProps) {
  const { t } = useI18n();
  const add = () => {
    let index = profiles.length + 1;
    while (profiles.some((key) => key.name?.trim() === t("models.numberedKey", { index }))) index++;
    onProfiles([...profiles, { id: `key-${Date.now()}`, name: t("models.numberedKey", { index }) }]);
  };
  const remove = (id: string) => {
    const next = { ...drafts };
    delete next[id];
    onDrafts(next);
    onProfiles(profiles.filter((item) => item.id !== id));
    onRemove?.(id);
  };
  return (
    <div className="space-y-2">
      <div className="text-[12px] font-medium text-tx-primary">{t("models.apiKeyLabel")}</div>
      {profiles.map((profile, i) => {
        const index = i + 1;
        const draft = drafts[profile.id] ?? "";
        const canSaveSeparately = profile.id === "default" || savedProfiles?.some((key) => key.id === profile.id);
        const update = (patch: Partial<ApiKeyConfig>) => onProfiles(profiles.map((item) =>
          item.id === profile.id ? { ...item, ...patch } : item));
        return (
          <div key={profile.id} className="space-y-2 rounded-lg border border-bd-subtle bg-canvas/40 p-2.5">
            {(onSaveKey || profiles.length > 1 || profile.api) && (
              <div className="flex flex-wrap items-center gap-2">
                <input className={`${FIELD} flex-1 basis-32`} aria-label={t("models.keyName", { index })}
                  value={profile.name ?? ""} placeholder={t("models.numberedKey", { index })}
                  onChange={(event) => update({ name: event.target.value })} />
                <div className="min-w-0 flex-1 basis-48">
                  <Select ariaLabel={t("models.keyProtocol", { index })} className={FIELD} value={profile.api ?? ""}
                    onChange={(value) => update({ api: (value || undefined) as ApiProtocol | undefined })}>
                    <option value="">{t("models.inheritProtocol")}</option>
                    {PROTOCOL_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                  </Select>
                </div>
                {profiles.length > 1 && <button type="button" className="cursor-pointer text-[11px] text-danger" onClick={() => remove(profile.id)}>{t("models.removeKey")}</button>}
              </div>
            )}
            <div className="flex gap-2">
              <input type="password" aria-label={i === 0 ? t(onSaveKey ? "models.apiKey" : "models.apiKeyOptional") : `${t("models.apiKeyLabel")} ${index}`}
                className={`${FIELD} flex-1 font-mono`} value={draft}
                placeholder={profile.hasApiKey ? "••••••••••••••••" : t("models.apiKeyPlaceholderNew")}
                onChange={(event) => onDrafts({ ...drafts, [profile.id]: event.target.value })} />
              {onSaveKey && canSaveSeparately && draft.trim() && <button type="button" className={PROVIDER_DIALOG_SECONDARY} onClick={() => onSaveKey(profile.id, draft.trim())}>{t("models.saveKey")}</button>}
              {onSaveKey && !draft.trim() && profile.hasApiKey && <button type="button" className="cursor-pointer rounded-lg px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-danger-bg hover:text-danger" onClick={() => onSaveKey(profile.id, null)}>{t("models.deleteBtn")}</button>}
            </div>
          </div>
        );
      })}
      <button type="button" className={PROVIDER_DIALOG_SECONDARY} onClick={add}>{t("models.addKey")}</button>
    </div>
  );
}
