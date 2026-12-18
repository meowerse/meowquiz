import "../../styles/picker.css";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { QuizWire } from "../../contracts/quiz";
import type { SessionView } from "../../contracts/session";
import type { GameCommand } from "../../core/commands";
import { teamHasHistory } from "../../core/session";
import { DEFAULT_SETTINGS, type Settings } from "../../core/settings";
import { autoReturnArg } from "../../core/verdict-timer";
import { OPTION_LETTERS } from "../../core/text";
import { sameSet } from "../../core/grading";
import { t } from "../../i18n";
import { loadWorkspace } from "../../services/persistence";
import { isTauri } from "../../services/shell";
import { currentAuth, loadSession, login, onSignOut } from "../../sync/connected/session";
import { hostAvailable, wsUrl } from "../../sync/connected/config";
import { RemoteSession, type RemoteSnapshot } from "../../sync/connected/remote-session";
import {
  forgetStored,
  listStored,
  readStored,
  remoteError,
  type Stored,
} from "../../sync/connected/stored";
import { useVerdictExpiry } from "../../sync/connected/use-verdict-expiry";
import { Button, Card, ConfirmDialog, IconButton, Notice, RichText, TeamDot } from "../components";
import { Icon } from "../icons";
import { useStagedView } from "../motion";
import { MediaSourceContext, useServices } from "../services-context";
import { createMediaSource } from "../../sync/connected/media";
import { Sheet } from "../sheet";
import { nav } from "../navigation-react";
import { RoomPanel, type RoomAsk } from "./remote-room";
import { TeamDialog } from "../team-dialog";

const LETTERS = OPTION_LETTERS;
const WIDE = "(min-width: 900px)";

function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = globalThis.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    () => globalThis.matchMedia(query).matches,
  );
}

/** A clock that ticks while `active`, for countdowns that are derived from absolute instants. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const id = globalThis.setInterval(() => setNow(Date.now()), 250);
    return () => globalThis.clearInterval(id);
  }, [active]);
  return now;
}

const clock = (ms: number): string => {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** Parks focus on the new stage after a change (never steals it from something the user focused). */
function useFocusOnStage(stage: string | undefined): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (document.activeElement && document.activeElement !== document.body) return;
    const target = document.querySelector<HTMLElement>("[data-stage-focus]");
    if (!target) return;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }, [stage]);
}

/** Pairing a screen by code needs the account: sign in, come back to this page. */

// ---- entry ---------------------------------------------------------------------------------

/**
 * `/remote`: the live control surface. Reload-safe (the room credential is stored on this device),
 * deep-linkable; without a credential it says so and offers the way in instead of a blank page.
 */
export default function RemotePage({
  onMenu,
  onSetup,
}: {
  onMenu: () => void;
  onSetup: () => void;
}) {
  // Two rooms may be stored (one record each); `?room=` or the picker chooses, else the newest.
  const [roomId, setRoomId] = useState(
    () => new URLSearchParams(location.search).get("room") ?? undefined,
  );
  const [, rerender] = useState(0);
  // Who is signed in is asked of the server: until it answers, decide NOTHING about the stored
  // rooms (a filter on an unknown account would hide the user's own and never recover).
  const { storage } = useServices();
  const [identity, setIdentity] = useState<{ known: boolean; sub?: string }>(() => {
    const now = currentAuth();
    return now ? { known: true, sub: now.sub } : { known: false };
  });
  useEffect(() => {
    if (identity.known) return;
    let live = true;
    const settle = (found: { sub: string } | null): void => {
      // Test build only (folded away otherwise): there is no cookie, the harness names the account.
      const synthetic = __MQ_SYNTHETIC__ ? localStorage.getItem("mq:synthetic-sub") : null;
      const sub = found?.sub ?? synthetic ?? undefined;
      if (live) setIdentity(sub === undefined ? { known: true } : { known: true, sub });
    };
    loadSession(storage).then(settle, () => settle(null));
    return () => {
      live = false;
    };
  }, [storage, identity.known]);
  // Only this account's records (and sub-less legacy ones) are offered; signed out, only the legacy ones.
  const sub = identity.sub;
  const stored = readStored(roomId, sub);
  const rooms = listStored(sub);
  if (isTauri() || !hostAvailable()) {
    return (
      <main className="app app-narrow remote-empty" data-testid="remote-page">
        <Notice inline message={t(isTauri() ? "connect.desktop" : "connect.unavailable")} />
        <Button variant="ghost" icon="back" onClick={onMenu}>
          {t("team.back")}
        </Button>
      </main>
    );
  }
  if (!identity.known) {
    return (
      <main className="app app-narrow remote-empty" data-testid="remote-page" aria-busy="true">
        <Notice inline message={t("rm.loading")} />
      </main>
    );
  }
  if (!stored) {
    return (
      <main className="app app-narrow remote-empty" data-testid="remote-page">
        <Card>
          <h1 className="section-title" data-stage-focus>
            {t("rm.empty.title")}
          </h1>
          <p>{t("rm.empty.body")}</p>
          <div className="rp-actions">
            <Button variant="primary" data-testid="remote-setup" onClick={onSetup}>
              {t("rm.empty.go")}
            </Button>
            <Button variant="ghost" icon="back" data-testid="remote-menu" onClick={onMenu}>
              {t("team.back")}
            </Button>
          </div>
        </Card>
      </main>
    );
  }
  return (
    <>
      {rooms.length > 1 ? (
        <select
          className="input app-picker remote-pick"
          data-testid="remote-room-pick"
          aria-label={t("rm.pickRoom")}
          value={stored.roomId}
          onChange={(event) => setRoomId(event.target.value)}
        >
          {rooms.map((room, i) => (
            <option key={room.roomId} value={room.roomId}>
              {t("rm.pickRoom")} {i + 1} · {room.roomId.slice(0, 6)}
            </option>
          ))}
        </select>
      ) : null}
      <RemoteRoom
        key={stored.roomId + stored.deviceId}
        stored={stored}
        onMenu={onMenu}
        onGone={() => {
          forgetStored(stored.roomId);
          setRoomId(undefined);
          rerender((n) => n + 1);
        }}
      />
    </>
  );
}

// ---- the room ------------------------------------------------------------------------------

function RemoteRoom({
  stored,
  onMenu,
  onGone,
}: {
  stored: Stored;
  onMenu: () => void;
  onGone: () => void;
}) {
  const [session] = useState(() => new RemoteSession(stored.token, { url: wsUrl(stored.roomId) }));
  const snap = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.get(),
  );
  const { storage } = useServices();
  // Images of this room: fetched with this device's token, shown as blob: URLs (never a bucket URL).
  const media = useMemo(
    () => createMediaSource(stored.roomId, stored.token),
    [stored.roomId, stored.token],
  );
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [ask, setAsk] = useState<RoomAsk | null>(null);
  const [sheet, setSheet] = useState(false);
  const [teamsOpen, setTeamsOpen] = useState(false);
  const [note, setNote] = useState("");
  const signInAgain = (fresh = false): Promise<void> =>
    login(storage, location.pathname, fresh).then((ok) => {
      if (!ok) setNote(t("library.signOutPending"));
    });
  const wide = useMedia(WIDE);
  const [auth, setAuth] = useState(currentAuth);
  useEffect(() => {
    let live = true;
    void loadSession(storage).then((found) => live && setAuth(found));
    return () => {
      live = false;
    };
  }, [storage]);

  useEffect(() => {
    session.start();
    const offSignOut = onSignOut(() => session.stop());
    const nudge = (): void => session.nudge();
    globalThis.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", nudge);
    return () => {
      globalThis.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", nudge);
      offSignOut();
      session.stop();
    };
  }, [session]);

  // Read-only: this page never writes the workspace the local game owns.
  useEffect(() => {
    let live = true;
    loadWorkspace(storage).then(
      (workspace) => live && setSettings(workspace.settings),
      () => undefined, // defaults are fine
    );
    return () => {
      live = false;
    };
  }, [storage]);

  const view = useVerdictExpiry(snap.view);
  const shown = useStagedView(view);
  useFocusOnStage(shown?.stage);

  const send = useCallback(
    (command: GameCommand): void => {
      setNote("");
      if (!session.command(command) && session.get().link !== "live") {
        setNote(t("connect.r.err.offline"));
      }
    },
    [session],
  );

  const isOwner = snap.self?.role === "owner";
  const isOperator = snap.self !== null && snap.operatorId === snap.self.deviceId;
  const live = snap.link === "live";
  const off = snap.pending || !live;
  // Leaving the controller never ends the room: ask first, in the app and in the browser alike.
  const [leaveAsk, setLeaveAsk] = useState(false);
  const roomEnded = snap.link === "ended";
  useEffect(() => {
    if (roomEnded) return undefined;
    nav.setGuard(
      () => true,
      () => setLeaveAsk(true),
    );
    return () => nav.setGuard(null);
  }, [roomEnded]);

  if (snap.link === "ended") {
    return (
      <main className="app app-narrow remote-empty" data-testid="remote-page">
        <Card>
          <h1 className="section-title" data-stage-focus>
            {t("connect.link.ended")}
          </h1>
          <p data-testid="connect-ended">
            {snap.ended === "signin"
              ? t("connect.err.auth")
              : snap.ended === "revoked"
                ? t("connect.ended.revoked")
                : t("connect.ended.closed")}
          </p>
          <div className="rp-actions">
            {snap.ended === "signin" ? (
              <Button
                variant="primary"
                data-testid="connect-signin-again"
                onClick={() =>
                  // The owner seat only rebinds after a login from the last five minutes.
                  void signInAgain(snap.self?.role !== "operator" && snap.self?.role !== "co_host")
                }
              >
                {t("connect.signIn")}
              </Button>
            ) : null}
            <Button variant="primary" data-testid="connect-forget" onClick={onGone}>
              {t("rm.ended.go")}
            </Button>
            <Button variant="ghost" icon="back" onClick={onMenu}>
              {t("team.back")}
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  const quiz = snap.quiz;
  const panel = (
    <RoomPanel
      snap={snap}
      session={session}
      stored={stored}
      auth={auth}
      onSignIn={() => void signInAgain()}
      onAsk={setAsk}
      canUndo={Boolean(snap.priv?.canUndo)}
      isOwner={isOwner}
      isOperator={isOperator}
      onTeams={() => setTeamsOpen(true)}
      expiresFallback={stored.createdAt + 24 * 3_600_000}
    />
  );
  const error = note || (snap.lastError ? remoteError(snap.lastError) : "");

  return (
    <MediaSourceContext.Provider value={media}>
      <ConfirmDialog
        open={leaveAsk}
        tone="primary"
        title={t("nav.leaveController.title")}
        message={t("nav.leaveController.message")}
        confirmLabel={t("nav.leaveController.leave")}
        cancelLabel={t("nav.leaveController.keep")}
        onCancel={() => setLeaveAsk(false)}
        onConfirm={() => {
          setLeaveAsk(false);
          onMenu();
        }}
      />
      <main className="app remote-app remote-shell" data-testid="remote-page">
        <header className="remote-head">
          <IconButton
            name="back"
            label={t("team.back")}
            onClick={() => setLeaveAsk(true)}
            data-testid="remote-menu"
          />
          <div className="remote-title">
            <h1 className="remote-quiz" title={quiz?.title ?? t("rm.title")}>
              {quiz?.title ?? t("rm.title")}
            </h1>
            <p
              className={`status-chip is-${snap.link}`}
              role="status"
              data-testid="connect-link"
              data-state={snap.link}
            >
              <span className="status-dot" aria-hidden="true" />
              {t(`connect.link.${snap.link}` as "connect.link.live")}
            </p>
          </div>
          {wide ? null : (
            <IconButton
              name="more"
              label={t("rm.room")}
              onClick={() => setSheet(true)}
              data-testid="remote-room-open"
            />
          )}
        </header>

        <div className="remote-layout">
          <div className="remote-main">
            {shown ? (
              <Scores
                view={shown}
                interactive={isOperator && shown.stage === "board" && !off}
                onTurn={(teamId) => send({ type: "set_turn", teamId })}
              />
            ) : null}
            {error ? <Notice inline tone="danger" message={error} /> : null}
            {!shown || !quiz ? (
              <p className="hint" data-testid="remote-loading">
                {t("connect.link.connecting")}
              </p>
            ) : (
              <Stage
                key={shown.stage}
                view={shown}
                quiz={quiz}
                isOperator={isOperator}
                off={off}
                snap={snap}
                settings={settings}
                send={send}
                onTakeover={() => session.takeover()}
                onBoardMenu={onMenu}
              />
            )}
          </div>
          {wide ? <aside className="remote-rail">{panel}</aside> : null}
        </div>

        {wide ? null : (
          <Sheet
            open={sheet}
            title={t("rm.room")}
            onClose={() => setSheet(false)}
            testid="room-sheet"
          >
            {panel}
          </Sheet>
        )}

        <TeamDialog
          open={teamsOpen && snap.priv !== null}
          teams={snap.priv?.session.teams ?? []}
          currentTeamId={snap.priv?.session.currentTeamId ?? null}
          hasHistory={(teamId) => {
            const state = snap.priv?.session;
            if (!state) return false;
            const team = state.teams.find((candidate) => candidate.id === teamId);
            return team
              ? teamHasHistory(team, state.answerHistory ?? [], state.lastUndo ?? null)
              : false;
          }}
          disabled={off || !isOperator}
          onAdd={(name) => send({ type: "add_team", name })}
          onRename={(teamId, name) => send({ type: "rename_team", teamId, name })}
          onColor={(teamId, colorIndex) => send({ type: "set_team_color", teamId, colorIndex })}
          onMove={(teamId, direction) => send({ type: "move_team", teamId, direction })}
          onAdjustScore={(teamId, delta) => send({ type: "adjust_score", teamId, delta })}
          onRemove={(teamId) => send({ type: "remove_team", teamId })}
          onArchive={(teamId) => send({ type: "archive_team", teamId })}
          onRestore={(teamId) => send({ type: "restore_team", teamId })}
          onClose={() => setTeamsOpen(false)}
        />

        <ConfirmDialog
          open={ask !== null}
          title={askTitle(ask)}
          message={askMessage(ask)}
          confirmLabel={askTitle(ask)}
          onCancel={() => setAsk(null)}
          onConfirm={() => {
            const what = ask;
            setAsk(null);
            if (what === "forget") return onGone();
            setNote("");
            const sent =
              what === "end"
                ? session.admin({ type: "close" })
                : what === "revokeAll"
                  ? session.admin({ type: "revoke_viewers" })
                  : typeof what === "object" && what !== null
                    ? session.admin({ type: "revoke", deviceId: what.revoke })
                    : session.command({ type: "finish_early" });
            // Never a silent no-op: the socket may be reconnecting, or another action is in flight.
            if (!sent && session.get().link !== "live") setNote(t("connect.r.err.offline"));
          }}
        />
      </main>
    </MediaSourceContext.Provider>
  );
}

function askTitle(ask: RoomAsk | null): string {
  if (typeof ask === "object" && ask !== null) return t("connect.display.revoke");
  if (ask === "end") return t("connect.session.end");
  if (ask === "revokeAll") return t("connect.display.revokeAll");
  if (ask === "finish") return t("connect.r.finish");
  return t("connect.forget");
}

function askMessage(ask: RoomAsk | null): string {
  if (typeof ask === "object" && ask !== null) return t("rm.revokeMessage", { name: ask.name });
  if (ask === "end") return t("connect.session.endMessage");
  if (ask === "revokeAll") return t("connect.display.revokeAllMessage");
  if (ask === "finish") return t("rm.finishMessage");
  return t("rm.forgetMessage");
}

// ---- header pieces -------------------------------------------------------------------------

function Scores({
  view,
  interactive,
  onTurn,
}: {
  view: SessionView;
  interactive: boolean;
  onTurn: (teamId: string) => void;
}) {
  return (
    <ol className="remote-scores" aria-label={t("connect.r.score")} data-testid="remote-scores">
      {view.teams.map((team) => {
        const current = team.id === view.currentTeamId;
        const body = (
          <>
            <TeamDot colorIndex={team.colorIndex} />
            <span className="rs-name">{team.name}</span>
            <span className="rs-score tabular">{team.score}</span>
            {current ? <span className="visually-hidden">{t("rm.turnNow")}</span> : null}
            {interactive ? (
              <span className="visually-hidden">{t("board.passTurn", { name: team.name })}</span>
            ) : null}
          </>
        );
        return (
          <li key={team.id} className={current ? "is-active" : ""}>
            {interactive ? (
              <button
                type="button"
                className="rs-pick"
                aria-pressed={current}
                onClick={() => onTurn(team.id)}
              >
                {body}
              </button>
            ) : (
              <span className="rs-pick">{body}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

// ---- stages --------------------------------------------------------------------------------

interface StageProps {
  view: SessionView;
  quiz: QuizWire;
  isOperator: boolean;
  off: boolean;
  snap: RemoteSnapshot;
  settings: Settings;
  send: (command: GameCommand) => void;
  onTakeover: () => void;
  onBoardMenu: () => void;
}

function Stage(props: StageProps) {
  const { view, isOperator, off, onTakeover } = props;
  return (
    <>
      <div className="remote-stage" data-testid="remote" data-stage={view.stage}>
        {view.stage === "board" ? <BoardStage {...props} /> : null}
        {view.stage === "question" ? <QuestionStage {...props} /> : null}
        {view.stage === "verdict" ? <VerdictStage {...props} /> : null}
        {view.stage === "results" ? <ResultsStage {...props} /> : null}
        {view.stage === "idle" ? <p className="hint">{t("connect.link.connecting")}</p> : null}
      </div>
      {isOperator ? null : (
        <div className="remote-bar" data-testid="remote-bar">
          <p className="remote-bar-note" data-testid="connect-operator-note">
            {props.snap.operatorId ? t("connect.control.other") : t("connect.control.none")}
          </p>
          <Button
            variant="primary"
            className="remote-primary"
            data-testid="connect-takeover"
            disabled={off}
            onClick={onTakeover}
          >
            {t("connect.control.take")}
          </Button>
        </div>
      )}
    </>
  );
}

function BoardStage({ view, quiz, isOperator, off, send }: StageProps) {
  const team = view.teams.find((candidate) => candidate.id === view.currentTeamId);
  return (
    <>
      <h2 className="remote-heading" data-stage-focus>
        {t("connect.r.pick")}
      </h2>
      {team ? (
        <p className="hint" data-testid="remote-turn">
          {t("rm.teamsTurn", { name: team.name })}
        </p>
      ) : null}
      <div className="remote-board">
        {quiz.themes.map((theme, ti) => (
          <section key={ti} className="remote-theme">
            <h3 className="remote-theme-name">{theme.name}</h3>
            <div className="remote-tiles">
              {theme.questions.map((_q, qi) => {
                const done = view.answered.includes(`${ti}:${qi}`);
                return (
                  <button
                    key={qi}
                    type="button"
                    className={`remote-tile ${done ? "is-done" : ""}`.trim()}
                    data-testid={`remote-tile-${ti}-${qi}`}
                    data-tile={`${ti}-${qi}`}
                    aria-label={t("board.tileLabel", {
                      name: theme.name,
                      questionIndex: (qi + 1) * 100,
                    })}
                    disabled={off || done || !isOperator}
                    onClick={() => send({ type: "select_question", theme: ti, question: qi })}
                  >
                    {done ? (
                      <Icon name="check" size={18} />
                    ) : (
                      <span className="tabular">{(qi + 1) * 100}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

function QuestionStage({ view, quiz, isOperator, off, settings, snap, send }: StageProps) {
  const { storage } = useServices();
  const open = view.open
    ? quiz.themes[view.open.themeIndex]?.questions[view.open.questionIndex]
    : null;
  const theme = view.open ? quiz.themes[view.open.themeIndex] : null;
  const choice = open?.type === "choice" ? open : null;
  const multi = open?.type === "multi" ? open : null;
  const optionQuestion = choice ?? multi;
  const [armed, setArmed] = useState<number | null>(null);
  const openKey = `${view.open?.themeIndex}:${view.open?.questionIndex}`;
  useEffect(() => setArmed(null), [openKey]);
  const revealed = view.reveal;
  const arm = autoReturnArg(settings.verdictAutoReturn, snap.features);
  const correctIndex = view.reveal ? view.correctOption : null;
  const correctIndexes = view.reveal ? (view.correctOptions ?? []) : [];
  const pickedIndexes = view.pickedOptions ?? [];

  const primary = useCallback((): void => {
    if (!isOperator || off) return;
    if (revealed) return;
    if (choice && armed !== null) send({ type: "pick_option", option: armed });
    else send({ type: "reveal_answer" });
  }, [isOperator, off, revealed, choice, armed, send]);
  const verdict = useCallback(
    (correct: boolean): void => {
      if (isOperator && !off && revealed) send({ type: "award_points", correct, ...arm });
    },
    [isOperator, off, revealed, send, arm],
  );

  // The local operator's keys: digit arms an option, Enter/Space locks it in (or reveals),
  // 1/2 judge after the reveal, Escape goes back to the board before the reveal.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("dialog, input, select, textarea")) return;
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (revealed) {
        if (event.key === "1") verdict(true);
        else if (event.key === "2") verdict(false);
        return;
      }
      if (event.key === "Escape") {
        if (isOperator && !off) send({ type: "cancel_question" });
        return;
      }
      if (
        target?.closest("button, a, [role='button']") &&
        (event.key === " " || event.key === "Enter")
      )
        return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        primary();
      } else if (choice && /^[1-6]$/.test(event.key)) {
        const index = Number(event.key) - 1;
        if (index < choice.options.length) setArmed(index);
      } else if (multi && /^[1-6]$/.test(event.key)) {
        const index = Number(event.key) - 1;
        if (index < multi.options.length && isOperator && !off) {
          send({ type: "toggle_option", option: index });
        }
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [revealed, choice, multi, isOperator, off, primary, verdict, send]);

  if (!open || !theme) return null;
  const value = view.value;
  const picked = view.pickedOption;
  const answer =
    open.type === "text"
      ? open.answer
      : open.type === "choice"
        ? `${LETTERS[open.correct] ?? ""}. ${open.options[open.correct] ?? ""}`
        : open.correct
            .map((index) => `${LETTERS[index] ?? String(index + 1)}. ${open.options[index] ?? ""}`)
            .join("; ");
  const pickedRight =
    revealed && optionQuestion
      ? choice
        ? picked !== null && picked === correctIndex
        : sameSet(pickedIndexes, correctIndexes)
      : false;
  const noPick = choice ? picked === null : pickedIndexes.length === 0;

  return (
    <>
      <section className="remote-card question-stage" data-testid="remote-question-card">
        <p className="eyebrow">
          {theme.name} · {t("ui.pointsShort", { value })}
        </p>
        <h2 className="remote-q" data-testid="remote-question" data-stage-focus>
          <RichText text={open.text} storage={storage} quizId="room" />
        </h2>
        {optionQuestion ? (
          <ul className="remote-options" aria-label={t("rm.options")}>
            {optionQuestion.options.map((option, index) => {
              const isCorrect = revealed
                ? choice
                  ? index === correctIndex
                  : correctIndexes.includes(index)
                : false;
              const isPicked = revealed
                ? choice
                  ? picked === index
                  : pickedIndexes.includes(index)
                : false;
              const active = choice ? armed === index : pickedIndexes.includes(index);
              const state = revealed
                ? isCorrect
                  ? "is-correct"
                  : isPicked
                    ? "is-wrong"
                    : "is-dim"
                : active
                  ? "is-armed"
                  : "";
              return (
                <li key={index}>
                  <button
                    type="button"
                    className={`remote-option ${state}`.trim()}
                    data-testid={`remote-option-${index}`}
                    aria-pressed={revealed ? isPicked : active}
                    disabled={revealed || off || !isOperator}
                    onClick={() =>
                      choice
                        ? setArmed(armed === index ? null : index)
                        : send({ type: "toggle_option", option: index })
                    }
                  >
                    <span className="ro-key" aria-hidden="true">
                      {LETTERS[index] ?? index + 1}
                    </span>
                    <RichText className="ro-text" text={option} storage={storage} quizId="room" />
                    {isCorrect ? (
                      <span className="ro-tag" data-testid="remote-option-correct">
                        <Icon name="check" size={16} />
                        <span className="visually-hidden">{t("rm.tag.correct")}</span>
                      </span>
                    ) : null}
                    {isPicked ? (
                      <span className="ro-tag" data-testid="remote-option-picked">
                        <Icon name="x" size={16} />
                        <span className="visually-hidden">{t("rm.tag.picked")}</span>
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
        {!revealed && optionQuestion ? (
          <p className="hint">{multi ? t("rm.multiHint") : t("rm.pickHint")}</p>
        ) : null}
        {revealed && optionQuestion ? (
          <p className="remote-result" data-testid="remote-result">
            {noPick
              ? t("rm.noPick")
              : multi
                ? t(pickedRight ? "rm.multiRight" : "rm.multiWrong")
                : pickedRight
                  ? t("rm.pickedRight", { letter: LETTERS[picked ?? 0] ?? "" })
                  : t("rm.pickedWrong", { letter: LETTERS[picked ?? 0] ?? "" })}
          </p>
        ) : null}
        <div className="remote-private">
          <p className="remote-private-head">
            <Icon name="eye" size={16} />
            {t("rm.private")}
          </p>
          <p>
            <strong>{t("connect.r.answer")}: </strong>
            <span data-testid="remote-answer">
              <RichText text={answer} storage={storage} quizId="room" />
            </span>
          </p>
          {open.notes ? (
            <p>
              <strong>{t("connect.r.notes")}: </strong>
              <RichText text={open.notes} storage={storage} quizId="room" />
            </p>
          ) : null}
        </div>
        <TimerRow view={view} settings={settings} disabled={off || !isOperator} send={send} />
        {revealed ? null : (
          <Button
            variant="ghost"
            icon="back"
            data-testid="remote-cancel"
            disabled={off || !isOperator}
            onClick={() => send({ type: "cancel_question" })}
          >
            {t("rm.backToBoard")}
          </Button>
        )}
      </section>

      {isOperator ? (
        <div className="remote-bar" data-testid="remote-bar">
          {revealed ? (
            <div className="remote-verdict">
              <Button
                variant="success"
                icon="check"
                className="remote-primary"
                data-testid="remote-correct"
                disabled={off}
                onClick={() => verdict(true)}
              >
                {t("question.correctPlus", { value })}
              </Button>
              <Button
                variant="danger"
                icon="x"
                className="remote-primary"
                data-testid="remote-wrong"
                disabled={off}
                onClick={() => verdict(false)}
              >
                {t("question.wrong")}
              </Button>
            </div>
          ) : choice && armed !== null ? (
            <Button
              variant="primary"
              icon="check"
              className="remote-primary"
              data-testid="remote-lock"
              disabled={off}
              onClick={primary}
            >
              {t("rm.lockIn", { letter: LETTERS[armed] ?? "" })}
            </Button>
          ) : (
            <Button
              variant="primary"
              icon="eye"
              className="remote-primary"
              data-testid="remote-reveal"
              disabled={off}
              onClick={primary}
            >
              {t("connect.r.reveal")}
            </Button>
          )}
        </div>
      ) : null}
    </>
  );
}

function TimerRow({
  view,
  settings,
  disabled,
  send,
}: {
  view: SessionView;
  settings: Settings;
  disabled: boolean;
  send: (command: GameCommand) => void;
}) {
  const waiting =
    !view.timerRunning && typeof view.timerStartsAt === "number" && view.timerDuration > 0;
  const ticking =
    waiting || Boolean(view.timerRunning && view.timerEndsAt && view.timerEndsAt > Date.now());
  const now = useNow(ticking);
  const seconds = settings.timerSeconds > 0 ? settings.timerSeconds : 30;
  if (view.timerDuration === 0) {
    return (
      <Button
        variant="ghost"
        icon="timer"
        data-testid="remote-timer-start"
        disabled={disabled}
        onClick={() => send({ type: "start_timer", seconds })}
      >
        {t("question.timerLabel", { timerSeconds: seconds })}
      </Button>
    );
  }
  const remaining = Math.max(
    0,
    Math.min(
      view.timerRunning && view.timerEndsAt ? view.timerEndsAt - now : view.timerRemaining,
      view.timerDuration * 1000,
    ),
  );
  return (
    <div className="remote-timer" data-testid="remote-timer">
      <span className={`timer-chip tabular ${remaining <= 0 ? "is-finished" : ""}`.trim()}>
        <Icon name="timer" size={16} />
        {clock(remaining)}
        {waiting ? (
          <span>
            {t("question.startIn", {
              seconds: Math.max(1, Math.ceil(((view.timerStartsAt ?? now) - now) / 1000)),
            })}
          </span>
        ) : null}
      </span>
      {view.timerRunning ? (
        <IconButton
          name="pause"
          label={t("question.pauseTimer")}
          disabled={disabled}
          onClick={() => send({ type: "pause_timer" })}
        />
      ) : (
        <IconButton
          name="play"
          label={t("question.resumeTimer")}
          disabled={disabled || remaining <= 0}
          onClick={() => send({ type: "resume_timer" })}
        />
      )}
      <IconButton
        name="refresh"
        label={t("question.resetTimer")}
        disabled={disabled}
        onClick={() => send({ type: "reset_timer" })}
      />
    </div>
  );
}

function VerdictStage({ view, isOperator, off, send }: StageProps) {
  const v = view.verdict;
  const returning = typeof v?.returnAt === "number";
  const now = useNow(returning);
  const left = returning && v?.returnAt ? Math.max(0, v.returnAt - now) : 0;
  return (
    <>
      <section className="remote-card" data-testid="remote-verdict">
        <h2 className="remote-q" data-stage-focus>
          {v?.correct ? t("verdict.correct") : t("question.wrong")}
        </h2>
        {v ? (
          <p>
            {v.correct
              ? t("rm.verdictRight", { name: v.teamName, points: v.awarded })
              : t("rm.verdictWrong", { name: v.teamName })}
          </p>
        ) : null}
        {returning ? (
          <p className="hint" data-testid="remote-countdown">
            {t("verdict.returnIn", { seconds: Math.max(1, Math.ceil(left / 1000)) })}
          </p>
        ) : null}
      </section>
      {isOperator ? (
        <div className="remote-bar" data-testid="remote-bar">
          <Button
            variant="primary"
            className="remote-primary"
            data-testid="remote-continue"
            disabled={off}
            onClick={() => send({ type: "continue" })}
          >
            {t("connect.r.continue")}
          </Button>
          {returning ? (
            <Button
              variant="secondary"
              className="remote-primary"
              data-testid="remote-hold"
              disabled={off}
              onClick={() => send({ type: "hold_verdict" })}
            >
              {t("verdict.hold")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ResultsStage({ view, onBoardMenu }: StageProps) {
  const ranked = view.teams
    .map((team, index) => ({ team, index }))
    .toSorted((a, b) => b.team.score - a.team.score);
  return (
    <section className="remote-card" data-testid="remote-results">
      <h2 className="remote-q" data-stage-focus>
        {t("connect.r.resultsHint")}
      </h2>
      <ol className="remote-standings">
        {ranked.map(({ team }) => (
          <li key={team.id}>
            <TeamDot colorIndex={team.colorIndex} />
            <span className="rs-name">{team.name}</span>
            <span className="rs-score tabular">{team.score}</span>
          </li>
        ))}
      </ol>
      <Button variant="ghost" icon="back" onClick={onBoardMenu}>
        {t("team.back")}
      </Button>
    </section>
  );
}
