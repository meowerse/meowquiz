import { useEffect, useState } from "react";
import type { StorageAdapter } from "../../contracts/storage";
import { t } from "../../i18n";
import { createRoom } from "../../sync/connected/api";
import {
  cancelPromotion,
  clearPromotion,
  closeRoomWithToken,
  forkLocally,
  runPromotion,
  type Promotion,
  type PromotionDeps,
} from "../../sync/connected/promotion";
import { loadSession } from "../../sync/connected/session";
import { errorText, writeStored } from "../../sync/connected/stored";
import { Button, Card, ConfirmDialog, Notice } from "../components";

/**
 * A local game with a promotion record: `pending` (read-only, retry or cancel) or `transferred`
 * (the room is the only live copy; open it, or fork locally from the checkpoint save).
 * `onChanged` re-reads the record and the saved game in the host.
 */
export function MovedOnlineBanner({
  storage,
  promotion,
  onOpenOnline,
  onChanged,
}: {
  storage: StorageAdapter;
  promotion: Promotion;
  onOpenOnline: () => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [askCancel, setAskCancel] = useState(false);
  const pending = promotion.state === "pending";

  const deps = async (): Promise<PromotionDeps | null> => {
    const auth = await loadSession(storage);
    if (!auth) return null;
    return {
      storage,
      create: (b) => createRoom(auth, b.quiz, b.teams, b.seed, { key: b.key, token: b.token }),
      saveCreds: (creds) => writeStored({ ...creds, createdAt: Date.now(), sub: auth.sub }),
      closeRoom: closeRoomWithToken,
    };
  };

  const retry = async (): Promise<void> => {
    setBusy(true);
    setNote("");
    try {
      const d = await deps();
      if (!d) return setNote(t("promo.signin"));
      const result = await runPromotion(d);
      if (result.kind === "transferred") onOpenOnline();
      else {
        setNote(result.kind === "changed" ? t("promo.changed") : errorText(result.error));
        // refused/changed cleared the record: the host brings the editable save back
        if (result.kind !== "pending") onChanged();
      }
    } catch (error) {
      setNote(errorText(error));
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  // App start: one automatic retry of a pending promotion (user action also retries).
  useEffect(() => {
    if (pending) void retry();
  }, []);

  const cancel = async (): Promise<void> => {
    setAskCancel(false);
    setBusy(true);
    try {
      const d = await deps();
      // Unsigned or unreachable: the record is dropped; an orphan room idles out (stated in the dialog).
      const { orphan } = d ? await cancelPromotion(d) : await cancelWithoutAuth();
      if (orphan) setNote(t("promo.orphan"));
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const cancelWithoutAuth = async (): Promise<{ orphan: boolean }> => {
    await clearPromotion(storage);
    return { orphan: true };
  };

  return (
    <Card>
      <h3 className="section-title">
        {pending ? t("promo.pending.title") : t("promo.moved.title")}
      </h3>
      <p data-testid="promotion-body">
        {pending ? t("promo.pending.body") : t("promo.moved.body")}
      </p>
      {note ? <Notice inline tone="danger" message={note} /> : null}
      {pending ? (
        <>
          <Button
            variant="primary"
            disabled={busy}
            data-testid="promotion-retry"
            onClick={() => void retry()}
          >
            {t("promo.pending.retry")}
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            data-testid="promotion-cancel"
            onClick={() => setAskCancel(true)}
          >
            {t("promo.pending.cancel")}
          </Button>
          <ConfirmDialog
            open={askCancel}
            title={t("promo.cancel.title")}
            message={t("promo.cancel.message")}
            confirmLabel={t("promo.cancel.ok")}
            cancelLabel={t("promo.cancel.back")}
            onCancel={() => setAskCancel(false)}
            onConfirm={() => void cancel()}
          />
        </>
      ) : (
        <>
          <Button variant="primary" data-testid="promotion-open" onClick={onOpenOnline}>
            {t("promo.moved.open")}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            data-testid="promotion-fork"
            onClick={() => {
              setBusy(true);
              void forkLocally(storage).then(onChanged, () => setBusy(false));
            }}
          >
            {t("promo.moved.fork")}
          </Button>
        </>
      )}
    </Card>
  );
}
