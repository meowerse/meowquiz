import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Quiz } from "../../contracts/quiz";
import type { ResultsSnapshot } from "../../contracts/arena";
import type { ArenaClientFrame, ArenaState } from "../../contracts/arena-transport";
import { t, followLanguage } from "../../i18n";
import {
  admitPlayer,
  SeatStorageError,
  arenaLink,
  enterArena,
  readSeat,
  rememberSeat,
  type Seat,
} from "../../services/arena-client";
import { assembleResults } from "../../services/arena-results";
import { ApiError } from "../../sync/connected/api";
import { login, onSignOut } from "../../sync/connected/session";
import { useServices } from "../services-context";
import { nav } from "../navigation-react";
import { Setup } from "./setup";
import { Live } from "./live";
import { Dashboard } from "./results";
import "../../styles/arena.css";

type Props = {
  quiz: Quiz | null;
  mode: "host" | "join" | "viewer";
  code: string;
  onClose: () => void;
};
type Connection = { seat: Seat; key: string };
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let live = true,
      lock: WakeLockSentinel | undefined;
    async function request() {
      if (document.hidden || !navigator.wakeLock) return;
      try {
        const next = await navigator.wakeLock.request("screen");
        if (!live) await next.release();
        else lock = next;
      } catch {
        /* Battery saver may deny the request. */
      }
    }
    void request();
    document.addEventListener("visibilitychange", request);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", request);
      void lock?.release();
    };
  }, [active]);
}

export function ArenaScreen(props: Props) {
  return <Room key={props.mode + props.code} {...props} />;
}
function Room({ quiz, mode, code, onClose }: Props) {
  const { storage } = useServices();
  const [needLogin, setNeedLogin] = useState(false);
  const [input, setInput] = useState(code);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [state, setState] = useState<ArenaState>();
  const [online, setOnline] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<ResultsSnapshot>();
  const [digest, setDigest] = useState("");
  const [savedKey, setSavedKey] = useState("");
  const resultKey = result ? result.snapshotId + ":" + digest : "";
  const activeResult = useRef("");
  useLayoutEffect(() => {
    activeResult.current = resultKey;
    return () => {
      activeResult.current = "";
    };
  }, [resultKey]);
  const secured = !!resultKey && resultKey === savedKey;
  const [renaming, setRenaming] = useState(false);
  const [gone, setGone] = useState(false);
  const [answer, setAnswer] = useState<{ q: string; r: number | number[]; stored: boolean }>();
  const link = useRef<ReturnType<typeof arenaLink> | null>(null);
  const pending = useRef<Extract<ArenaClientFrame, { t: "answer" }> | null>(null);
  const viewer = mode === "viewer";
  useEffect(() => {
    if (!viewer) return;
    const lang = new URLSearchParams(location.search).get("lang");
    if (lang !== "ru" && lang !== "en") return;
    followLanguage(lang);
    return () => followLanguage(null);
  }, [viewer]);
  const phase = result ? "results" : state?.view.phase;
  useWakeLock(!!connection && phase !== "results");
  function enter(seat: Seat, key: string) {
    if (mode !== "join") rememberSeat(key, seat);
    setError("");
    setConnection({ seat, key });
  }
  async function join(value: string) {
    const normalized = value.toUpperCase().replace(/[\s-]/g, "");
    const key = mode + ":" + normalized;
    setBusy(true);
    setError("");
    try {
      if (!viewer && !navigator.locks) throw new SeatStorageError();
      const seat = viewer
        ? (readSeat(key) ?? (await enterArena(normalized, true)))
        : await navigator.locks.request("mq:arena:" + key, () => admitPlayer(normalized));
      if (!viewer && code !== normalized)
        history.replaceState(history.state, "", "/arena?code=" + encodeURIComponent(normalized));
      enter(seat, key);
    } catch (e) {
      if (e instanceof SeatStorageError) return setError(t("arenaUi.storage"));
      const reason = e instanceof ApiError ? e.code : "";
      setError(
        reason === "locked" || reason === "full" || reason === "ended"
          ? t(`arenaUi.${reason}`)
          : reason === "CODE_INVALID"
            ? t("arenaUi.invalid")
            : t("arenaUi.error"),
      );
    } finally {
      setBusy(false);
    }
  }
  const started = useRef(false);
  useEffect(() => {
    if (started.current || mode === "host") return;
    started.current = true;
    if (viewer || (code && readSeat(mode + ":" + code))) void join(code);
  }, [mode, viewer, code]);
  useEffect(() => {
    if (!connection) return;
    const { seat, key } = connection;
    let active = true;
    let parts: ReturnType<typeof assembleResults> | undefined;
    let final = false;
    let firstState = true;
    const mismatch = () => {
      if (active) setError(t("arenaUi.mismatch"));
    };
    const socket = arenaLink(
      seat,
      (frame) => {
        if ("stored" in frame) {
          setAnswer((prev) => prev && { ...prev, stored: true });
          pending.current = null;
          return;
        }
        if (!("t" in frame)) {
          setAnswer(undefined);
          pending.current = null;
          setError(t("arenaUi.late"));
          return;
        }
        switch (frame.t) {
          case "state": {
            const q = frame.view.question?.q;
            if (!final) setState(frame);
            setNeedLogin(false);
            setError((prev) =>
              prev === t("arenaUi.late") && frame.view.phase !== "open" ? "" : prev,
            );
            final = frame.view.phase === "results";
            setOffset(frame.serverNow - Date.now());
            setOnline(true);
            if (
              pending.current &&
              (pending.current.q !== q || frame.view.me?.stored || frame.view.phase !== "open")
            )
              pending.current = null;
            // Reconcile with the room before retrying. Never send an old answer into a new question.
            if (firstState && pending.current) socket.send(pending.current);
            firstState = false;
            setAnswer((prev) =>
              prev?.q === q && (frame.view.me?.stored || pending.current) ? prev : undefined,
            );
            break;
          }
          case "rename_rejected":
            setRenaming(false);
            setError(
              frame.reason === "locked" || frame.reason === "limit"
                ? t(`arenaUi.${frame.reason}`)
                : t("arenaUi.badName"),
            );
            break;
          case "renamed":
            setRenaming(false);
            setState((prev) =>
              prev?.view.me
                ? { ...prev, view: { ...prev.view, me: { ...prev.view.me, nick: frame.nick } } }
                : prev,
            );
            break;
          case "error":
            setRenaming(false);
            setError(t("arenaUi.error"));
            break;
          case "results_ready":
            if (mode !== "host") return;
            setOnline(true);
            try {
              parts = assembleResults(frame);
            } catch {
              parts = undefined;
              mismatch();
            }
            break;
          case "results_chunk":
            if (!parts) return mismatch();
            void parts(frame).then((data) => {
              if (active && data) {
                setDigest(data.sha256);
                setResult(data.snapshot);
                setError("");
              }
            }, mismatch);
            break;
          case "results_error":
            mismatch();
            break;
          case "results_gone":
            setGone(true);
            rememberSeat(key, null);
            setError(t("arenaUi.gone"));
            break;
        }
      },
      (closeCode) => {
        setRenaming(false);
        setOnline(false);
        if (
          closeCode === 4001 ||
          closeCode === 4002 ||
          closeCode === 1003 ||
          (closeCode === 4003 && mode !== "join")
        )
          rememberSeat(key, null);
        if (final) return;
        if (closeCode === 4401 && mode === "host") setNeedLogin(true);
        if ([4001, 4002, 4003, 4401, 1002, 1003].includes(closeCode)) {
          setError(
            closeCode === 4003
              ? t("arenaUi.replaced")
              : closeCode === 4002
                ? t("arenaUi.ended")
                : t("arenaUi.denied"),
          );
          setAnswer(undefined);
          pending.current = null;
        } else {
          firstState = true;
        }
      },
    );
    link.current = socket;
    const off = onSignOut(() => {
      if (mode === "host") {
        rememberSeat(key, null);
        socket.close();
        nav.setGuard(null);
        onClose();
      }
    });
    return () => {
      active = false;
      socket.close();
      off();
      link.current = null;
    };
  }, [connection, mode]);
  function send(frame: ArenaClientFrame) {
    if (frame.t === "rename" && renaming) return;
    if (frame.t === "answer" && pending.current) return;
    if (!link.current?.send(frame)) {
      setError(t("arenaUi.offline"));
      return;
    }
    setError("");
    if (frame.t === "rename") setRenaming(true);
    if (frame.t === "answer") {
      pending.current = frame;
      setAnswer({ ...frame, stored: false });
    }
  }
  useEffect(() => {
    if (!secured || !online || !result || !digest || gone) return;
    link.current?.send({ t: "results_ack", snapshotId: result.snapshotId, sha256: digest });
  }, [secured, online, result, digest, gone]);
  useEffect(() => {
    if (!digest || secured) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    nav.setGuard(
      () => true,
      () => {
        if (confirm(t("arenaUi.unsaved"))) {
          nav.setGuard(null);
          onClose();
        }
      },
    );
    return () => {
      nav.setGuard(null);
      window.removeEventListener("beforeunload", warn);
    };
  }, [digest, secured, onClose]);
  function leave() {
    if (digest && !secured && !confirm(t("arenaUi.unsaved"))) return;
    if ((!connection && !result) || viewer) {
      onClose();
      return;
    }
    setNeedLogin(false);
    setConnection(null);
    setState(undefined);
    setOnline(false);
    setResult(undefined);
    setDigest("");
    setSavedKey("");
    setRenaming(false);
    setGone(false);
    setError("");
    setAnswer(undefined);
    pending.current = null;
  }
  return (
    <main className={"arena ar-" + mode} data-testid="arena-screen" data-phase={phase ?? "setup"}>
      <header className="ar-row">
        <h1>{t("arenaUi.title")}</h1>
        {connection && phase !== "results" && (
          <span role="status">
            {online
              ? t("arenaUi.connected")
              : state
                ? t("arenaUi.offline")
                : t("arenaUi.connecting")}
          </span>
        )}
        <button onClick={leave}>
          {connection && !result ? t("arenaUi.leave") : t("arenaUi.close")}
        </button>
      </header>
      {error && (
        <div className="ar-row" role="alert">
          {error}
          {needLogin && (
            <button
              onClick={() =>
                void login(storage, "/arena?host=1", connection?.seat.owner === true).then(
                  (ok) => {
                    if (!ok) setError(t("library.signOutPending"));
                  },
                  () => setError(t("arenaUi.error")),
                )
              }
            >
              {t("connect.signIn")}
            </button>
          )}
          {connection && !result && (
            <button
              onClick={() => {
                setError("");
                setConnection({ ...connection });
              }}
            >
              {t("arenaUi.retry")}
            </button>
          )}
        </div>
      )}
      {result ? (
        <Dashboard
          key={resultKey}
          snapshot={result}
          secured={secured}
          secure={() => {
            if (activeResult.current === resultKey) setSavedKey(resultKey);
          }}
          discard={
            digest &&
            !gone &&
            online &&
            (state?.role === "owner" || (!state && connection?.seat.owner))
              ? () => send({ t: "results_discard", snapshotId: result.snapshotId })
              : null
          }
        />
      ) : connection ? (
        state && (
          <fieldset className="ar-card" disabled={!online && phase !== "results"}>
            <Live
              state={state}
              offset={offset}
              send={send}
              renaming={renaming}
              pick={answer?.r}
              stored={!!answer?.stored}
            />
          </fieldset>
        )
      ) : mode === "host" ? (
        <Setup quiz={quiz} enter={enter} open={setResult} />
      ) : (
        <form
          className="ar-card ar-join-form"
          onSubmit={(e) => {
            e.preventDefault();
            void join(input);
          }}
        >
          <h2>{viewer ? t("arenaUi.viewer") : t("arenaUi.joinTitle")}</h2>
          <label>
            {t("arenaUi.code")}
            <input
              data-testid="arena-join-code"
              value={input}
              maxLength={32}
              autoCapitalize="characters"
              autoComplete="off"
              onChange={(e) => setInput(e.target.value)}
            />
          </label>
          <button className="ar-primary" data-testid="arena-join" disabled={!input.trim() || busy}>
            {t("arenaUi.join")}
          </button>
        </form>
      )}
    </main>
  );
}
