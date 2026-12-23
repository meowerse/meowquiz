import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DeviceState } from "../../contracts/library";
import type { StorageAdapter } from "../../contracts/storage";
import {
  fetchSession,
  createHttpApi,
  postLogout,
  type SessionInfo,
} from "../../services/library-api";
import { SyncEngine, type SyncEvent, type SyncStatus } from "../../services/library-sync";
import {
  activateSpace,
  bootSession,
  lockSpace,
  readDevice,
  settlePendingLogout,
  viewDevice,
} from "../../services/library-spaces";
import { accountKey, accountRoot, scoped } from "../../services/scoped-storage";
import { migrateLegacyJournal } from "../../services/persistence";
import { t } from "../../i18n";
import { nav } from "../navigation-react";
import type { Source } from "../../services/public-api";
import { Notice } from "../components";
import type { CloudHandle, HostProps } from "./cloud";
import { LibraryBar, LibraryPanel, SignOutDialog } from "./library-panel";
import "../../styles/library.css";

type Identity = { sub: string; k: string; signedIn: boolean } | null;
type Tone = "info" | "success" | "danger";

const SYNC_INTERVAL_MS = 5 * 60_000;

function noticeFor(event: SyncEvent): { message: string; tone: Tone } | null {
  switch (event.kind) {
    case "conflict-copy":
      return { message: t("library.conflictNotice"), tone: "info" };
    case "edit-kept":
      return { message: t("library.editKept"), tone: "info" };
    case "unlinked":
      return { message: t("library.unlinked"), tone: "info" };
    case "not-synced":
      if (event.code === "VIDEO") return { message: t("online.noVideo"), tone: "danger" };
      if (event.code === "TEXT_ONLY") return { message: t("online.textOnly"), tone: "danger" };
      return { message: t("library.notSynced", { reason: event.code }), tone: "danger" };
    default:
      return null;
  }
}

/** The cached `sub` of a space (offline start has no session round trip). */
async function cachedSub(root: StorageAdapter, k: string): Promise<string | null> {
  try {
    const raw = JSON.parse((await root.readText(`${accountRoot(k)}/sync.json`)) ?? "null") as {
      sub?: string;
    } | null;
    return typeof raw?.sub === "string" ? raw.sub : null;
  } catch {
    return null;
  }
}

/**
 * Cloud library shell (flag VITE_MQ_LIBRARY): resolves the identity from the BFF session (never a
 * token in JS), owns the sync engine for the account space, and renders the host over the right
 * storage root. Only the `meowquiz-host` lock holder mounts this.
 */
export default function LibraryShell({
  storage,
  renderHost,
}: {
  storage: StorageAdapter;
  renderHost: (props: HostProps) => ReactNode;
}) {
  const [device, setDevice] = useState<DeviceState | null>(null);
  const [identity, setIdentity] = useState<Identity>(null);
  const [engine, setEngine] = useState<SyncEngine | null>(null);
  const [status, setStatus] = useState<{ status: SyncStatus; pending: number }>({
    status: "idle",
    pending: 0,
  });
  const [notice, setNotice] = useState<{ message: string; tone: Tone } | null>(null);
  const [publishSource, setPublishSource] = useState<Source>();
  const [panel, setPanel] = useState(false);
  const [signOut, setSignOut] = useState(false);
  // What the Online panel wants done once the shell's sign-out finished (clear its own state).
  const afterSignOut = useRef<(() => void) | null>(null);
  const [booted, setBooted] = useState(false);
  // Bumped when the panel changed a library behind the host's back (import): remounts the host list.
  const [listRev, setListRev] = useState(0);

  // Boot: finish a queued logout first, then resolve who we are.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const boot = await bootSession(storage, postLogout, fetchSession);
      let dev = boot.dev;
      const session: SessionInfo = boot.session;
      let next: Identity = null;
      if (session.state === "in") {
        const k = await accountKey(session.sub);
        if (dev.active && dev.active !== k) dev = await lockSpace(storage, dev.active); // another account's data never shows
        if (dev.locked.includes(k)) dev = await activateSpace(storage, k); // the same sub is back: the locked data returns
        next = { sub: session.sub, k, signedIn: true };
      } else if (session.state === "preview") {
        if (dev.active) dev = await lockSpace(storage, dev.active);
        setNotice({ message: t("connect.err.preview"), tone: "danger" });
      } else if (session.state === "gone") {
        if (dev.active) dev = await lockSpace(storage, dev.active);
        setNotice({ message: t("library.gone"), tone: "danger" });
      } else if (dev.active) {
        const sub = await cachedSub(storage, dev.active);
        if (sub) next = { sub, k: dev.active, signedIn: false };
      }
      if (!alive) return;
      if (next) migrateLegacyJournal(next.k, next.sub);
      setDevice(dev);
      setIdentity(next);
      setBooted(true);
    })();
    return () => {
      alive = false;
    };
  }, [storage]);

  const space = useMemo(
    () => (identity ? scoped(storage, accountRoot(identity.k)) : null),
    [storage, identity],
  );

  // The engine lives as long as the identity does, whichever space is shown.
  useEffect(() => {
    if (!identity || !space) return undefined;
    const e = new SyncEngine({
      storage: space,
      api: createHttpApi(),
      sub: identity.sub,
      deviceStorage: storage,
      onStatus: (s, pending) => setStatus({ status: s, pending }),
      onEvent: (event) => {
        if (event.kind === "gone") {
          void lockSpace(storage, identity.k).then(setDevice);
          setIdentity(null);
          setNotice({ message: t("library.gone"), tone: "danger" });
        }
        const n = noticeFor(event);
        if (n) setNotice(n);
      },
    });
    setEngine(e);
    void e.start();
    const trigger = (): void => void e.syncNow();
    const onVisible = (): void => {
      if (document.visibilityState === "visible" || document.visibilityState === "hidden")
        trigger();
    };
    globalThis.addEventListener("focus", trigger);
    globalThis.addEventListener("online", trigger);
    document.addEventListener("visibilitychange", onVisible);
    const interval = globalThis.setInterval(() => {
      if (document.visibilityState === "visible") trigger();
    }, SYNC_INTERVAL_MS);
    return () => {
      void e.stop();
      globalThis.removeEventListener("focus", trigger);
      globalThis.removeEventListener("online", trigger);
      document.removeEventListener("visibilitychange", onVisible);
      globalThis.clearInterval(interval);
      setEngine(null);
    };
  }, [identity, space, storage]);

  // Booted offline from the cached account: once a sync succeeds the cookie is proven, so show signed in.
  useEffect(() => {
    if (!identity || identity.signedIn || status.status !== "idle") return undefined;
    let alive = true;
    void fetchSession().then((session) => {
      if (alive && session.state === "in" && session.sub === identity.sub)
        setIdentity({ ...identity, signedIn: true });
    });
    return () => {
      alive = false;
    };
  }, [identity, status.status]);

  const [selection, setSelection] = useState<{ storage: StorageAdapter; id: string } | null>(null);
  const viewCloud = Boolean(identity && device?.active === identity.k);
  const switchTo = useCallback(
    async (next: "device" | "cloud", id = "") => {
      const target = next === "cloud" ? space : storage;
      if (!target || !identity || target === (viewCloud ? space : storage)) return;
      try {
        const dev =
          next === "cloud" ? await activateSpace(storage, identity.k) : await viewDevice(storage);
        setSelection({ storage: target, id });
        setDevice(dev);
      } catch {
        setNotice({ message: t("library.offline"), tone: "danger" });
      }
    },
    [identity, storage, space, viewCloud],
  );

  if (!booted) return null;

  const cloud: CloudHandle | undefined =
    viewCloud && engine && identity
      ? { engine, sub: identity.sub, key: identity.k, ...status }
      : undefined;
  const hostStorage = cloud && space ? space : storage;
  const signIn = (href: string) =>
    void settlePendingLogout(storage).then((ok) =>
      ok
        ? location.assign(href)
        : setNotice({ message: t("library.signOutPending"), tone: "danger" }),
    );
  const discover = (source?: Source) => {
    setPublishSource(source);
    setPanel(false);
    nav.push({ name: "discover" });
  };
  const bar = (
    <LibraryBar
      signedIn={identity?.signedIn ?? false}
      hasSpace={identity !== null}
      hasLocked={Boolean(device?.locked.length)}
      status={status.status}
      pending={status.pending}
      onOpen={() => setPanel(true)}
      onSignIn={signIn}
      onDiscover={() => discover()}
    />
  );

  return (
    <>
      <Notice
        message={notice?.message ?? ""}
        tone={notice?.tone ?? "info"}
        {...(notice ? { onDismiss: () => setNotice(null) } : {})}
      />
      <Fragment key={`${cloud ? `cloud:${identity?.k}` : "device"}:${listRev}`}>
        {renderHost({
          storage: hostStorage,
          initialQuiz: selection?.storage === hostStorage ? selection.id : undefined,
          otherLibrary:
            space && engine && identity
              ? {
                  engine,
                  storage: cloud ? storage : space,
                  select: (id) => void switchTo(cloud ? "device" : "cloud", id),
                  status: status.status,
                }
              : undefined,
          cloud,
          bar,
          discovery: {
            signedIn: Boolean(identity?.signedIn && engine),
            ...(publishSource ? { publishSource } : {}),
            onSignIn: (pid, fresh) => {
              const back = pid && /^p_[0-9a-f]{32}$/.test(pid) ? "/discover?p=" + pid : "/discover";
              signIn(
                `/api/auth/login?return=${encodeURIComponent(back)}${fresh ? "&fresh=1" : ""}`,
              );
            },
            onCopy: async (quiz) => {
              if (!engine || !identity?.signedIn) throw new Error();
              const { id } = await engine.copyPublic(quiz);
              await engine.syncNow();
              setNotice(
                (await engine.cleanRevision(id))
                  ? { message: t("library.importDone", { n: 1 }), tone: "success" }
                  : { message: t("library.pending", { n: 1 }), tone: "info" },
              );
            },
          },
          requestSignOut:
            identity && engine && space
              ? (after) => {
                  afterSignOut.current = after;
                  setSignOut(true);
                }
              : undefined,
        })}
      </Fragment>
      <LibraryPanel
        key={identity?.k ?? "signed-out"}
        view={cloud ? "cloud" : "device"}
        onView={(v) => void switchTo(v)}
        open={panel}
        onClose={() => setPanel(false)}
        root={storage}
        space={space}
        engine={engine}
        signedIn={identity?.signedIn ?? false}
        onSignOut={() => {
          setPanel(false);
          setSignOut(true);
        }}
        onLockedRemoved={async () => {
          const updated = await readDevice(storage);
          setDevice(updated);
          if (!identity && !updated.locked.length) setPanel(false);
        }}
        onPublish={discover}
        onChanged={() => setListRev((r) => r + 1)}
        notify={setNotice}
      />
      {identity && engine && space ? (
        <SignOutDialog
          open={signOut}
          root={storage}
          space={space}
          engine={engine}
          k={identity.k}
          onCancel={() => {
            setSignOut(false);
            afterSignOut.current = null;
          }}
          onDone={() => {
            setSignOut(false);
            setIdentity(null);
            setSelection(null);
            afterSignOut.current?.();
            afterSignOut.current = null;
            void readDevice(storage).then(setDevice);
          }}
        />
      ) : null}
    </>
  );
}
