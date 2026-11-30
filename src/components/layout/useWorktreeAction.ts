import { useRef, useState } from "react";
import { appAlert, appPrompt } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";

export function useWorktreeAction() {
  const { t } = useI18n();
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  const run = async (source: string, create: (revision: string) => Promise<unknown>, fork = false) => {
    if (busyRef.current || !source) return false;
    busyRef.current = true;
    try {
      const revision = await appPrompt({
        title: t(fork ? "worktree.fork" : "worktree.new"),
        message: `${source}\n\n${t(fork ? "worktree.forkHint" : "worktree.createHint")}`,
        defaultValue: "HEAD",
        inputLabel: t("worktree.revision"),
        confirmLabel: t("worktree.create"),
        required: true,
      });
      if (revision === null) return false;
      setBusy(true);
      const outcome = await create(revision.trim());
      return outcome !== false && outcome !== null;
    } catch (error) {
      void appAlert({ title: t("worktree.error"), message: String(error) });
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return { busy, run };
}
