import { textOnly } from "../../services/text-only";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Source } from "../../services/public-api";
import type { StorageAdapter } from "../../contracts/storage";
import { createHttpApi } from "../../services/library-api";
import { hostAvailable } from "../../sync/connected/config";
import { forgetSession, loadSession } from "../../sync/connected/session";
import type { SyncEngine, SyncStatus, Unsynced } from "../../services/library-sync";
import {
  exportCloudLibrary,
  importToCloud,
  inCloudIds,
  keepIndependentCopies,
  lockedSummary,
  finishSignOut,
  removeSpace,
} from "../../services/library-spaces";
import { QuizLibrary, type QuizSummary } from "../../services/library";
import { downloadBytes } from "../../services/shell";
import { formatBytes } from "../../services/stats";
import { t, tn } from "../../i18n";
import { Icon } from "../icons";
import { Button, ConfirmDialog, LockedHint, useDialogDismiss } from "../components";

type Notify = (n: { message: string; tone: "info" | "success" | "danger" } | null) => void;

const statusText = (status: SyncStatus, pending: number): string => {
  if (status === "syncing") return t("library.syncing");
  if (status === "offline" || status === "error") return t("library.offline");
  if (status === "signin") return t("library.signinNeeded");
  if (status === "gone") return t("library.gone");
  return pending > 0 ? t("library.pending", { n: pending }) : t("library.synced");
};

/** Account actions live inside the launch card. */
export function LibraryBar(props: {
  signedIn: boolean;
  hasSpace: boolean;
  hasLocked: boolean;
  status: SyncStatus;
  pending: number;
  onOpen: () => void;
  onDiscover: () => void;
  /** Leaves for the sign-in once a queued logout is settled (see `settlePendingLogout`). */
  onSignIn: (href: string) => void;
}) {
  if (!__MQ_PUBLIC__ && !props.hasSpace && !props.hasLocked && !hostAvailable()) return null;
  const login = `/api/auth/login?return=${encodeURIComponent(location.pathname)}`;
  return (
    <div className="library-bar" data-testid="library-bar">
      <span className="library-status" role="status" data-testid="library-status">
        {props.hasSpace ? statusText(props.status, props.pending) : null}
      </span>
      {props.signedIn || !hostAvailable() ? null : (
        <a
          className="button button-secondary"
          href={login}
          data-testid="library-signin"
          onClick={(event) => {
            event.preventDefault();
            props.onSignIn(login);
          }}
        >
          <Icon name="cloud" size={18} />
          {t("connect.signIn")}
        </a>
      )}
      {__MQ_PUBLIC__ && <Button onClick={props.onDiscover}>{t("pub.title")}</Button>}
      {props.hasSpace || props.hasLocked ? (
        <Button icon="cloud" variant="secondary" onClick={props.onOpen} data-testid="library-open">
          {t("library.open")}
        </Button>
      ) : null}
    </div>
  );
}

function PanelDialog({
  open,
  locked,
  onClose,
  children,
}: {
  open: boolean;
  /** Work in flight or an import selection: Esc and the backdrop must not discard it. */
  locked: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [hint, setHint] = useState("");
  const dismiss = useDialogDismiss(
    onClose,
    locked ? t("library.lockedBusy") : false,
    open,
    setHint,
  );
  useEffect(() => {
    if (!locked) setHint("");
  }, [locked]);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      {...dismiss}
      onClose={onClose}
      data-testid="library-panel"
    >
      <div className="dialog-panel">
        <h2 id={titleId} className="dialog-title">
          {t("library.title")}
        </h2>
        {open ? children : null}
        <LockedHint message={hint} />
        <div className="dialog-actions">
          <Button variant="ghost" onClick={onClose}>
            {t("library.close")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}

export function LibraryPanel(props: {
  view: "device" | "cloud";
  onView: (v: "device" | "cloud") => void;
  open: boolean;
  onClose: () => void;
  root: StorageAdapter;
  space: StorageAdapter | null;
  engine: SyncEngine | null;
  signedIn: boolean;
  onSignOut: () => void;
  onChanged: () => void;
  onLockedRemoved: () => Promise<void>;
  onPublish: (source: Source) => void;
  notify: Notify;
}) {
  const { root, space, engine, notify } = props;
  const [local, setLocal] = useState<QuizSummary[]>([]);
  const [cloudQuizzes, setCloudQuizzes] = useState<QuizSummary[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [removeOriginal, setRemoveOriginal] = useState(false);
  const [inCloud, setInCloud] = useState<Set<string>>(new Set());
  const [historyOf, setHistoryOf] = useState("");
  const [source, setSource] = useState<Source | null>(null);
  const [revs, setRevs] = useState<{ rev: number; bytes: number }[]>([]);
  const [locked, setLocked] = useState<{ spaces: number; quizzes: number; bytes: number } | null>(
    null,
  );
  const [removeLocked, setRemoveLocked] = useState(false);
  const [busy, setBusy] = useState(false);
  // Preview phase: the online entry shows only behind `/?preview=1` (a convenience; the server gates).
  const hostAvailableNow = props.signedIn && __MQ_CONNECTED__ && hostAvailable();

  const load = useCallback(async () => {
    setLocal(await new QuizLibrary(root).list());
    if (space) setCloudQuizzes(await new QuizLibrary(space, { stableIds: true }).list());
    setLocked(await lockedSummary(root));
    setInCloud(engine ? await inCloudIds(root, engine) : new Set());
  }, [root, space, engine]);

  useEffect(() => {
    if (props.open) void load();
  }, [props.open, load]);

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await task();
    } catch (error) {
      notify({
        message: error instanceof Error ? error.message : t("library.offline"),
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  };

  const doImport = (): Promise<void> =>
    run(async () => {
      if (!engine || !space) return;
      const uids = await importToCloud({
        root,
        space,
        engine,
        localIds: [...picked],
        removeOriginal,
      });
      setPicked(new Set());
      notify({ message: t("library.importDone", { n: uids.length }), tone: "success" });
      await engine.syncNow();
      await load();
      props.onChanged();
    });

  const showHistory = (uid: string): Promise<void> =>
    run(async () => {
      setSource(null);
      setHistoryOf(uid);
      const r = await engine?.history(uid);
      setRevs(r?.ok ? r.value : []);
      if (__MQ_PUBLIC__ && props.signedIn && engine && r?.ok) {
        const clean = await engine.cleanRevision(uid);
        if (clean && r.value.some((row) => row.rev === clean.rev && row.hash === clean.hash))
          setSource(clean);
      }
    });

  const restore = (rev: number): Promise<void> =>
    run(async () => {
      const result = await engine?.restoreRevision(historyOf, rev);
      notify({
        message: result === "ok" ? t("library.restored") : t("library.offline"),
        tone: result === "ok" ? "success" : "danger",
      });
      if (result === "ok") await showHistory(historyOf);
    });

  const startOnline = (rev: number): Promise<void> =>
    run(async () => {
      const [{ startFromRevision }, { writeStored, errorText }] = await Promise.all([
        import("../../sync/connected/revision-start"),
        import("../../sync/connected/stored"),
      ]);
      const auth = await loadSession(root);
      if (!auth) throw new Error(t("connect.err.auth"));
      try {
        writeStored({
          ...(await startFromRevision(createHttpApi(), auth, historyOf, rev)),
          createdAt: Date.now(),
          sub: auth.sub,
        });
      } catch (failure) {
        throw new Error(errorText(failure), { cause: failure });
      }
      location.assign("/remote");
    });

  const doExport = (): Promise<void> =>
    run(async () => {
      if (!space) return;
      const out = await exportCloudLibrary(space);
      downloadBytes(out.bytes, out.filename);
      notify({ message: t("library.exportDone", { name: out.filename }), tone: "success" });
    });

  return (
    <PanelDialog
      open={props.open}
      locked={busy || picked.size > 0}
      onClose={() => {
        setPicked(new Set()); // a dropped selection must not keep the reopened panel locked
        props.onClose();
      }}
    >
      {engine ? (
        <section className="library-section">
          <h3>{t("library.spaceLabel")}</h3>
          <p className="field-hint">{t("library.spaceHint")}</p>
          <div className="library-destination">
            {(["device", "cloud"] as const).map((v) => (
              <Button
                key={v}
                disabled={busy || picked.size > 0}
                data-testid={`space-${v}`}
                icon={v === "cloud" ? "cloud" : "monitor"}
                aria-pressed={props.view === v}
                variant={props.view === v ? "primary" : "secondary"}
                onClick={() => {
                  props.onClose();
                  props.onView(v);
                }}
              >
                {t(v === "cloud" ? "library.spaceCloud" : "library.spaceDevice")}
              </Button>
            ))}
          </div>
          <Button onClick={() => void engine.syncNow()}>{t("library.syncNow")}</Button>
        </section>
      ) : null}

      {engine ? (
        <section className="library-section" aria-label={t("library.importTitle")}>
          <h3>{t("library.importTitle")}</h3>
          <p className="field-hint">{t("library.importHint")}</p>
          {textOnly ? <p className="field-hint">{t("online.textOnly")}</p> : null}
          {local.some((q) => q.hasVideo) ? (
            <p className="field-hint">{t("online.noVideo")}</p>
          ) : null}
          {local.length === 0 ? <p className="field-hint">{t("library.importNone")}</p> : null}
          <ul className="library-list">
            {local.map((q) => (
              <li key={q.id}>
                <label>
                  <input
                    type="checkbox"
                    disabled={q.blockedOnline}
                    checked={picked.has(q.id)}
                    onChange={(e) =>
                      setPicked((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(q.id);
                        else next.delete(q.id);
                        return next;
                      })
                    }
                  />
                  {q.title}
                  {inCloud.has(q.id) ? (
                    <span className="field-hint" data-testid="library-in-cloud">
                      {" "}
                      {t("library.inCloud")}
                    </span>
                  ) : null}
                </label>
              </li>
            ))}
          </ul>
          <label>
            <input
              type="checkbox"
              checked={removeOriginal}
              data-testid="library-import-remove"
              onChange={(e) => setRemoveOriginal(e.target.checked)}
            />{" "}
            {t("library.importRemove")}
          </label>
          <Button
            variant="primary"
            disabled={busy || picked.size === 0}
            onClick={() => void doImport()}
            data-testid="library-import"
          >
            {t("library.importAction")}
          </Button>
        </section>
      ) : null}

      {engine ? (
        <section className="library-section" aria-label={t("library.history")}>
          <h3>{t("library.history")}</h3>
          <ul className="library-list">
            {cloudQuizzes.map((q) => (
              <li key={q.id}>
                <Button variant="ghost" disabled={busy} onClick={() => void showHistory(q.id)}>
                  {q.title}
                </Button>
              </li>
            ))}
          </ul>
          {historyOf ? (
            revs.length === 0 ? (
              <p className="field-hint">{t("library.historyEmpty")}</p>
            ) : (
              <ul className="library-list" data-testid="library-revisions">
                {revs.map((r) => (
                  <li key={r.rev}>
                    {t("library.rev", { rev: r.rev, size: formatBytes(r.bytes) })}
                    <Button variant="ghost" disabled={busy} onClick={() => void restore(r.rev)}>
                      {t("library.restore")}
                    </Button>
                    {__MQ_PUBLIC__ &&
                      props.signedIn &&
                      source?.uid === historyOf &&
                      source.rev === r.rev && (
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const clean = await engine.cleanRevision(historyOf);
                              if (clean?.rev === source.rev && clean.hash === source.hash)
                                props.onPublish(clean);
                              else {
                                setSource(null);
                                notify({ message: t("pub.conflict"), tone: "danger" });
                              }
                            })
                          }
                        >
                          {t("pub.publish")}
                        </Button>
                      )}
                    {__MQ_CONNECTED__ && hostAvailableNow ? (
                      <Button
                        variant="ghost"
                        disabled={busy}
                        data-testid="library-start-online"
                        onClick={() => void startOnline(r.rev)}
                      >
                        {t("library.startConnected")}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )
          ) : (
            <p className="field-hint">{t("library.historyPick")}</p>
          )}
        </section>
      ) : null}

      {space ? (
        <section className="library-section">
          <Button disabled={busy} onClick={() => void doExport()} data-testid="library-export">
            {t("library.export")}
          </Button>
        </section>
      ) : null}

      {locked && locked.spaces > 0 ? (
        <section className="library-section" data-testid="library-locked">
          <p className="field-hint">
            {t("library.lockedData", {
              quizzes: tn("plural.quizzes", locked.quizzes),
              size: formatBytes(locked.bytes),
            })}
          </p>
          <Button variant="danger" onClick={() => setRemoveLocked(true)}>
            {t("library.lockedRemove")}
          </Button>
          <ConfirmDialog
            open={removeLocked}
            title={t("library.lockedRemove")}
            message={t("library.signOutDiscardConfirm")}
            confirmLabel={t("library.lockedRemove")}
            cancelLabel={t("library.cancel")}
            onCancel={() => setRemoveLocked(false)}
            onConfirm={() => {
              setRemoveLocked(false);
              void run(async () => {
                const { readDevice } = await import("../../services/library-spaces");
                for (const k of (await readDevice(root)).locked) await removeSpace(root, k);
                await props.onLockedRemoved();
                await load();
              });
            }}
          />
        </section>
      ) : null}

      {props.signedIn ? (
        <section className="library-section">
          <Button variant="danger" onClick={props.onSignOut} data-testid="library-signout">
            {t("library.signOut")}
          </Button>
        </section>
      ) : null}
      <p className="field-hint">{t("library.honesty")}</p>
    </PanelDialog>
  );
}

/** Sign-out policy (spec 2.9): local lock/removal first, then the server logout (queued if offline). */
export function SignOutDialog(props: {
  open: boolean;
  root: StorageAdapter;
  space: StorageAdapter;
  engine: SyncEngine;
  k: string;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { root, space, engine, k } = props;
  const [unsynced, setUnsynced] = useState<Unsynced[] | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [scanFailed, setScanFailed] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const messageId = useId();
  const [hint, setHint] = useState("");
  const dismiss = useDialogDismiss(
    props.onCancel,
    busy ? t("library.lockedSigningOut") : false,
    props.open,
    setHint,
  );
  useEffect(() => {
    if (!busy) setHint("");
  }, [busy]);

  const scan = useCallback(async () => {
    setScanFailed(false);
    setCopyFailed(false);
    setUnsynced(null);
    try {
      setUnsynced(await engine.unsynced());
    } catch {
      setScanFailed(true);
    }
  }, [engine]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) {
      d.showModal();
      setDiscard(false);
      void scan();
    } else if (!props.open && d.open) d.close();
  }, [props.open, scan]);

  const finish = async (mode: "remove" | "lock"): Promise<void> => {
    setBusy(true);
    try {
      await finishSignOut(root, engine, k, mode, forgetSession);
      props.onDone();
    } finally {
      setBusy(false);
    }
  };

  const syncAgain = async (): Promise<void> => {
    setBusy(true);
    try {
      await engine.syncNow();
      await scan();
    } finally {
      setBusy(false);
    }
  };

  const keepCopy = async (): Promise<void> => {
    setBusy(true);
    try {
      // Drain pending sync before reading the files. Keep it stopped through cache removal.
      await engine.stop();
      const current = await engine.unsynced();
      // A sync while the dialog was open may have changed which files the user chose.
      if (JSON.stringify(current) !== JSON.stringify(unsynced)) {
        setUnsynced(current);
        throw new Error(t("library.signOutCopyFailed"));
      }
      await keepIndependentCopies(root, space, current, k);
    } catch {
      setCopyFailed(true);
      await engine.start();
      return;
    } finally {
      setBusy(false);
    }
    await finish("remove");
  };

  const exportNow = async (): Promise<void> => {
    const out = await exportCloudLibrary(space);
    downloadBytes(out.bytes, out.filename);
  };

  const clean = unsynced !== null && unsynced.length === 0;
  return (
    <dialog
      ref={ref}
      className="dialog"
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      {...dismiss}
      onClose={props.onCancel}
      data-testid="signout-dialog"
    >
      <div className="dialog-panel">
        <h2 id={titleId} className="dialog-title">
          {t("library.signOutTitle")}
        </h2>
        {unsynced === null ? (
          <p id={messageId} className="dialog-message">
            {t(scanFailed ? "library.signOutScanFailed" : "library.syncing")}
          </p>
        ) : clean ? (
          <p id={messageId} className="dialog-message">
            {t("library.signOutSynced")}
          </p>
        ) : (
          <p id={messageId} className="dialog-message" data-testid="signout-unsynced">
            {t("library.signOutUnsynced", { n: unsynced.length })}
          </p>
        )}
        {unsynced?.some((u) => u.kind === "draft") ? (
          <p className="dialog-message">{t("library.signOutDrafts")}</p>
        ) : null}
        {copyFailed ? <p role="alert">{t("library.signOutCopyFailed")}</p> : null}
        {discard ? <p className="dialog-message">{t("library.signOutDiscardConfirm")}</p> : null}
        <LockedHint message={hint} />
        <div className="dialog-actions">
          <Button variant="ghost" disabled={busy} onClick={props.onCancel}>
            {t("library.cancel")}
          </Button>
          {clean ? (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void finish("remove")}
              data-testid="signout-confirm"
            >
              {t("library.signOutConfirm")}
            </Button>
          ) : unsynced || scanFailed ? (
            <>
              <Button disabled={busy} onClick={() => void syncAgain()}>
                {t("library.syncNow")}
              </Button>
              <Button disabled={busy} onClick={() => void exportNow()}>
                {t("library.signOutExport")}
              </Button>
              <Button
                disabled={busy || scanFailed}
                onClick={() => void keepCopy()}
                data-testid="signout-keepcopy"
              >
                {t("library.signOutKeepCopy")}
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void finish("lock")}
                data-testid="signout-keeplocked"
              >
                {t("library.signOutKeepLocked")}
              </Button>
              <Button
                variant="danger"
                disabled={busy || scanFailed}
                onClick={() => (discard ? void finish("remove") : setDiscard(true))}
                data-testid="signout-discard"
              >
                {t("library.signOutDiscard")}
              </Button>
            </>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}
