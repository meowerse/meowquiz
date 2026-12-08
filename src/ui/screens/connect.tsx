import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Quiz } from "../../contracts/quiz";
import { serializeQuiz } from "../../core/quiz";
import { fmtDate, t, tn } from "../../i18n";
import { isArmingDelay } from "../../core/verdict-timer";
import { useVerdictExpiry } from "../../sync/connected/use-verdict-expiry";
import {
  ApiError,
  claimPairing,
  createRoom,
  joinPrivileged,
  ownedRooms,
  recoverOwner,
  type DeviceCreds,
} from "../../sync/connected/api";
import {
  beginSignIn,
  currentAuth,
  signInSynthetic,
  signOut,
  type AuthSession,
  type SignInIntent,
} from "../../sync/connected/auth";
import { hostAvailable, wsUrl } from "../../sync/connected/config";
import { RemoteSession, type RemoteSnapshot } from "../../sync/connected/remote-session";
import type { GameCommand } from "../../core/commands";
import { Button, Card, ConfirmDialog, Field, Notice } from "../components";
import { isTauri } from "../../services/shell";
import { QrCode } from "../qr-code";

const STORE_KEY = "meowquiz:room";
const DAY = 24 * 3_600_000;

interface Stored extends DeviceCreds {
  createdAt: number;
}

function readStored(): Stored | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return null;
    const r = raw as Record<string, unknown>;
    return typeof r["roomId"] === "string" &&
      typeof r["deviceId"] === "string" &&
      typeof r["token"] === "string" &&
      typeof r["createdAt"] === "number"
      ? (r as unknown as Stored)
      : null;
  } catch {
    return null;
  }
}

function writeStored(value: Stored | null): void {
  try {
    if (value) localStorage.setItem(STORE_KEY, JSON.stringify(value));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // storage blocked: the room still works until this tab closes
  }
}

function errorText(error: unknown): string {
  if (!(error instanceof ApiError)) return t("connect.err.generic");
  if (error.status === 0) return t("connect.err.network");
  if (error.status === 401 || error.code === "FRESH_AUTH_REQUIRED") return t("connect.err.auth");
  if (error.status === 429) return t("connect.err.rate");
  if (error.code === "ROOM_FULL") return t("connect.err.full");
  if (error.code === "CODE_INVALID") return t("connect.err.code");
  if (error.code === "QUIZ_INVALID" || error.code === "QUIZ_HAS_MEDIA") {
    return t("connect.err.quiz");
  }
  return t("connect.err.generic");
}

const REMOTE_ERRORS = new Set([
  "STALE_EPOCH",
  "REVISION_CONFLICT",
  "INVALID_TRANSITION",
  "FORBIDDEN",
]);

function remoteError(code: string): string {
  return REMOTE_ERRORS.has(code)
    ? t(`connect.r.err.${code}` as "connect.r.err.STALE_EPOCH")
    : t("connect.r.err.other");
}

export default function ConnectScreen({
  quiz,
  teamCount,
  verdictAutoReturn,
  intent,
  onBack,
}: {
  quiz: Quiz | null;
  teamCount: number;
  /** Settings: seconds the verdict stays before the room returns to the board; 0 is off. */
  verdictAutoReturn: number;
  /** Set when this page load is the return from Meowerse sign-in. */
  intent: SignInIntent | "failed" | null;
  onBack: () => void;
}) {
  const [auth, setAuth] = useState<AuthSession | null>(currentAuth);
  const [stored, setStored] = useState<Stored | null>(readStored);
  const [error, setError] = useState<string>(intent === "failed" ? t("connect.signInFailed") : "");
  const [busy, setBusy] = useState(false);
  const [recoverRoom, setRecoverRoom] = useState<string | null>(
    intent && intent !== "failed" && intent.after === "recover" ? (intent.roomId ?? null) : null,
  );
  const [owned, setOwned] = useState<string[]>([]);

  const guard = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  };

  const adopt = (creds: DeviceCreds, createdAt = Date.now()): void => {
    const next = { ...creds, createdAt };
    writeStored(next);
    setStored(next);
  };

  // A signed-in owner without a room on this device may have one elsewhere (lost phone).
  useEffect(() => {
    if (!auth || stored) return;
    let live = true;
    ownedRooms(auth).then(
      (rooms) => live && setOwned(rooms),
      () => undefined, // listing is a convenience; sign-in problems surface on the next action
    );
    return () => {
      live = false;
    };
  }, [auth, stored]);

  const signIn = (fresh: boolean, base: SignInIntent): void => {
    const next = { ...base, ...(quiz ? { quizId: quiz.id } : {}) };
    if (__MQ_SYNTHETIC__) {
      setAuth(signInSynthetic(localStorage.getItem("mq:synthetic-sub") ?? "tester"));
      if (next.after === "recover" && next.roomId) setRecoverRoom(next.roomId);
      return;
    }
    void beginSignIn(next, fresh);
  };

  let body;
  if (isTauri()) body = <Notice inline message={t("connect.desktop")} />;
  else if (!hostAvailable()) body = <Notice inline message={t("connect.unavailable")} />;
  else if (stored) {
    body = (
      <Room
        verdictAutoReturn={verdictAutoReturn}
        stored={stored}
        auth={auth}
        onGone={() => {
          writeStored(null);
          setStored(null);
        }}
        onSignIn={() => signIn(false, { after: "connect" })}
      />
    );
  } else if (!auth) {
    body = (
      <Card>
        <p>{t("connect.signInWhy")}</p>
        <Button
          variant="primary"
          data-testid="connect-signin"
          onClick={() => signIn(false, { after: "connect" })}
        >
          {t("connect.signIn")}
        </Button>
      </Card>
    );
  } else {
    body = (
      <>
        <Upload
          quiz={quiz}
          teamCount={teamCount}
          busy={busy}
          onUpload={(names) =>
            guard(async () => {
              if (!quiz) return;
              adopt(await createRoom(auth, serializeQuiz(quiz), names));
            })
          }
        />
        <JoinCoHost
          busy={busy}
          onJoin={(code) => guard(async () => adopt(await joinPrivileged(auth, code)))}
        />
        {owned.map((roomId) => (
          <Card key={roomId}>
            <h2 className="section-title">{t("connect.recover.title")}</h2>
            <p>{t("connect.recover.found")}</p>
            <p className="hint">{t("connect.recover.message")}</p>
            <Button
              data-testid="connect-recover"
              onClick={() => signIn(true, { after: "recover", roomId })}
            >
              {t("connect.recover.start")}
            </Button>
          </Card>
        ))}
        <Button variant="ghost" onClick={() => (signOut(), setAuth(null))}>
          {t("connect.signOut")}
        </Button>
      </>
    );
  }

  return (
    <main className="app app-connect" data-testid="connect-screen">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onBack} data-testid="connect-back">
          {t("team.back")}
        </Button>
        <span className="toolbar-title">{t("connect.title")}</span>
      </header>
      <section className="connect-body">
        <p className="hint">{t("connect.offlineNote")}</p>
        {error ? <Notice inline tone="danger" message={error} /> : null}
        {body}
      </section>
      <ConfirmDialog
        open={recoverRoom !== null}
        tone="danger"
        title={t("connect.recover.title")}
        message={t("connect.recover.message")}
        confirmLabel={t("connect.recover.confirm")}
        onCancel={() => setRecoverRoom(null)}
        onConfirm={() => {
          const room = recoverRoom;
          setRecoverRoom(null);
          if (!room || !auth) return;
          void guard(async () => adopt(await recoverOwner(auth, room)));
        }}
      />
    </main>
  );
}

function Upload({
  quiz,
  teamCount,
  busy,
  onUpload,
}: {
  quiz: Quiz | null;
  teamCount: number;
  busy: boolean;
  onUpload: (names: string[]) => Promise<void>;
}) {
  const [names, setNames] = useState(() =>
    Array.from({ length: Math.max(2, teamCount) }, (_, i) => t("team.default", { index: i + 1 })),
  );
  const wire = useMemo(() => (quiz ? serializeQuiz(quiz) : null), [quiz]);
  if (!quiz || !wire) return <Notice inline message={t("connect.noQuiz")} />;
  const count = quiz.themes.reduce((sum, theme) => sum + theme.questions.length, 0);
  const hasMedia = JSON.stringify(wire).includes("[[img:");
  return (
    <Card>
      <h2 className="section-title">{t("connect.uploadTitle")}</h2>
      <p data-testid="connect-upload-body">
        {t("connect.uploadBody", { title: quiz.title, count: tn("plural.questions", count) })}
      </p>
      {hasMedia ? <Notice inline tone="danger" message={t("connect.hasMedia")} /> : null}
      <div className="connect-teams">
        {names.map((name, index) => (
          <Field key={index} label={t("connect.teamLabel", { index: index + 1 })}>
            <input
              className="input"
              data-testid={`connect-team-${index}`}
              value={name}
              maxLength={40}
              onChange={(event) =>
                setNames((current) => current.map((n, i) => (i === index ? event.target.value : n)))
              }
            />
          </Field>
        ))}
      </div>
      <Button
        variant="primary"
        data-testid="connect-upload"
        disabled={busy || hasMedia || names.some((n) => !n.trim())}
        onClick={() => void onUpload(names.map((n) => n.trim()))}
      >
        {busy ? t("connect.uploading") : t("connect.upload")}
      </Button>
    </Card>
  );
}

function CodeInput({
  label,
  action,
  busy,
  testid,
  length,
  onSubmit,
}: {
  label: string;
  action: string;
  busy: boolean;
  testid: string;
  length: number;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  return (
    <form
      className="connect-code-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (code.trim()) onSubmit(code.trim().toUpperCase());
      }}
    >
      <Field label={label}>
        <input
          className="input"
          data-testid={`${testid}-input`}
          value={code}
          maxLength={length}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setCode(event.target.value)}
        />
      </Field>
      <Button
        variant="secondary"
        type="submit"
        data-testid={`${testid}-go`}
        disabled={busy || !code.trim()}
      >
        {action}
      </Button>
    </form>
  );
}

function JoinCoHost({ busy, onJoin }: { busy: boolean; onJoin: (code: string) => void }) {
  return (
    <Card>
      <h2 className="section-title">{t("connect.join.title")}</h2>
      <CodeInput
        label={t("connect.join.input")}
        action={t("connect.join.go")}
        busy={busy}
        testid="connect-join"
        length={8}
        onSubmit={onJoin}
      />
    </Card>
  );
}

// ---- the live room -------------------------------------------------------------------------

function Room({
  stored,
  auth,
  verdictAutoReturn,
  onGone,
  onSignIn,
}: {
  verdictAutoReturn: number;
  stored: Stored;
  auth: AuthSession | null;
  onGone: () => void;
  onSignIn: () => void;
}) {
  const [session] = useState(() => new RemoteSession(stored.token, { url: wsUrl(stored.roomId) }));
  const snap = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.get(),
  );
  const [confirm, setConfirm] = useState<"end" | "revokeAll" | null>(null);
  const [pairError, setPairError] = useState("");
  const [pairDone, setPairDone] = useState(false);

  useEffect(() => {
    session.start();
    const nudge = (): void => session.nudge();
    globalThis.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", nudge);
    return () => {
      globalThis.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", nudge);
      session.stop();
    };
  }, [session]);

  const isOwner = snap.self?.role === "owner";
  const isOperator = snap.self !== null && snap.operatorId === snap.self.deviceId;
  const priv = snap.priv;
  const viewerCode = priv?.codes.find((c) => c.kind === "viewer" && c.expiresAt > snap.serverNow);
  const inviteCode = priv?.codes.find(
    (c) => c.kind === "privileged" && c.expiresAt > snap.serverNow,
  );
  const displays = priv?.devices.filter((d) => d.role === "viewer") ?? [];
  const controllers = priv?.devices.filter((d) => d.role !== "viewer") ?? [];
  const link = viewerCode ? `${location.origin}/viewer#join=${viewerCode.code}` : "";

  if (snap.link === "ended") {
    return (
      <Card>
        <p data-testid="connect-ended">
          {snap.ended === "revoked" ? t("connect.ended.revoked") : t("connect.ended.closed")}
        </p>
        <Button variant="primary" data-testid="connect-forget" onClick={onGone}>
          {t("connect.forget")}
        </Button>
      </Card>
    );
  }

  return (
    <>
      <Card>
        <p
          className={`connect-link is-${snap.link}`}
          role="status"
          data-testid="connect-link"
          data-state={snap.link}
        >
          {t(`connect.link.${snap.link}` as "connect.link.live")}
        </p>
        <p className="hint" data-testid="connect-expiry">
          {t("connect.expiry", {
            hours: 12,
            when: fmtDate(priv?.roomExpiresAt ?? stored.createdAt + DAY, {
              dateStyle: "short",
              timeStyle: "short",
            }),
          })}
        </p>
      </Card>

      <Card>
        <h2 className="section-title">{t("connect.remote")}</h2>
        {snap.lastError ? (
          <Notice inline tone="danger" message={remoteError(snap.lastError)} />
        ) : null}
        <Remote
          snap={snap}
          isOperator={isOperator}
          autoReturn={verdictAutoReturn}
          send={(c) => session.command(c)}
        />
      </Card>

      <Card>
        <h2 className="section-title">{t("connect.displays")}</h2>
        {displays.length === 0 ? <p className="hint">{t("connect.displays.none")}</p> : null}
        <ul className="connect-list" data-testid="connect-displays">
          {displays.map((d, i) => (
            <li key={d.deviceId} data-testid="connect-display">
              <span>{d.label || t("connect.display.default", { n: i + 1 })}</span>
              <span className="hint">
                {d.connected ? t("connect.display.live") : t("connect.display.idle")}
              </span>
              <Button
                variant="ghost"
                data-testid="connect-display-revoke"
                disabled={snap.pending}
                onClick={() => session.admin({ type: "revoke", deviceId: d.deviceId })}
              >
                {t("connect.display.revoke")}
              </Button>
            </li>
          ))}
        </ul>
        {viewerCode ? (
          <div className="connect-code" data-testid="connect-viewer-code">
            <p className="hint">{t("connect.code.hint", { url: `${location.host}/viewer` })}</p>
            <p
              className="display-code"
              aria-label={t("connect.code.label")}
              data-testid="connect-code"
            >
              {viewerCode.code}
            </p>
            <QrCode text={link} label={t("connect.code.qr")} />
          </div>
        ) : null}
        <div className="connect-actions">
          <Button
            variant="primary"
            data-testid="connect-mint-viewer"
            disabled={snap.pending || snap.link !== "live"}
            onClick={() => session.admin({ type: "mint", kind: "viewer" })}
          >
            {t("connect.code.show")}
          </Button>
          {displays.length > 0 ? (
            <Button variant="ghost" onClick={() => setConfirm("revokeAll")}>
              {t("connect.display.revokeAll")}
            </Button>
          ) : null}
        </div>
        <h3 className="section-title">{t("connect.pair.title")}</h3>
        <CodeInput
          label={t("connect.pair.input")}
          action={t("connect.pair.go")}
          busy={!auth}
          testid="connect-pair"
          length={6}
          onSubmit={(code) => {
            setPairError("");
            setPairDone(false);
            if (!auth) return onSignIn();
            claimPairing(auth, code, stored).then(
              () => setPairDone(true),
              (failure) => setPairError(errorText(failure)),
            );
          }}
        />
        {pairDone ? <Notice inline tone="success" message={t("connect.pair.done")} /> : null}
        {pairError ? <Notice inline tone="danger" message={pairError} /> : null}
        {!auth ? (
          <Button variant="ghost" data-testid="connect-pair-signin" onClick={onSignIn}>
            {t("connect.signIn")}
          </Button>
        ) : null}
      </Card>

      <Card>
        <h2 className="section-title">{t("connect.control")}</h2>
        <p data-testid="connect-operator">
          {isOperator
            ? t("connect.control.operator")
            : snap.operatorId
              ? t("connect.control.other")
              : t("connect.control.none")}
        </p>
        <div className="connect-actions">
          {isOperator ? (
            <Button
              data-testid="connect-release"
              disabled={snap.pending}
              onClick={() => session.release()}
            >
              {t("connect.control.release")}
            </Button>
          ) : (
            <Button
              variant="primary"
              data-testid="connect-takeover"
              disabled={snap.pending || snap.link !== "live"}
              onClick={() => session.takeover()}
            >
              {t("connect.control.take")}
            </Button>
          )}
          {isOwner ? (
            <Button
              data-testid="connect-mint-privileged"
              disabled={snap.pending}
              onClick={() => session.admin({ type: "mint", kind: "privileged" })}
            >
              {t("connect.control.invite")}
            </Button>
          ) : null}
        </div>
        {inviteCode ? (
          <div data-testid="connect-invite">
            <p className="display-code">{inviteCode.code}</p>
            <p className="hint">{t("connect.control.inviteHint")}</p>
          </div>
        ) : null}
        <ul className="connect-list">
          {controllers.map((d) => (
            <li key={d.deviceId}>
              <span>
                {d.label ||
                  (d.role === "owner" ? t("connect.device.owner") : t("connect.device.coHost"))}
                {d.deviceId === snap.self?.deviceId ? ` (${t("connect.device.this")})` : ""}
              </span>
              <span className="hint">
                {d.connected ? t("connect.display.live") : t("connect.display.idle")}
              </span>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <h2 className="section-title">{t("connect.session")}</h2>
        <div className="connect-actions">
          {isOwner ? (
            <Button variant="danger" data-testid="connect-end" onClick={() => setConfirm("end")}>
              {t("connect.session.end")}
            </Button>
          ) : null}
          <Button variant="ghost" data-testid="connect-forget" onClick={onGone}>
            {t("connect.forget")}
          </Button>
        </div>
      </Card>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "end" ? t("connect.session.end") : t("connect.display.revokeAll")}
        message={
          confirm === "end"
            ? t("connect.session.endMessage")
            : t("connect.display.revokeAllMessage")
        }
        confirmLabel={confirm === "end" ? t("connect.session.end") : t("connect.display.revokeAll")}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          session.admin(confirm === "end" ? { type: "close" } : { type: "revoke_viewers" });
          setConfirm(null);
        }}
      />
    </>
  );
}

// ---- the phone remote ----------------------------------------------------------------------

function Remote({
  snap,
  isOperator,
  autoReturn,
  send,
}: {
  snap: RemoteSnapshot;
  isOperator: boolean;
  autoReturn: number;
  send: (command: GameCommand) => boolean;
}) {
  const view = useVerdictExpiry(snap.view);
  const { quiz } = snap;
  // Absent (not 0) when off: the schema only knows the real delays.
  const arm = isArmingDelay(autoReturn) ? { autoReturn } : {};
  if (!view || !quiz) return <p className="hint">{t("connect.link.connecting")}</p>;
  const off = snap.pending || snap.link !== "live";
  const act = (command: GameCommand) => () => void send(command);
  const open = view.open
    ? quiz.themes[view.open.themeIndex]?.questions[view.open.questionIndex]
    : null;
  const answer = open
    ? open.type === "text"
      ? open.answer
      : (open.options[open.correct] ?? "")
    : "";
  return (
    <div className="remote" data-testid="remote" data-stage={view.stage}>
      <ol className="remote-scores" aria-label={t("connect.r.score")}>
        {view.teams.map((team) => (
          <li key={team.name}>
            <span>{team.name}</span> <span className="tabular">{team.score}</span>
          </li>
        ))}
      </ol>
      {snap.pending ? <p className="hint">{t("connect.r.pending")}</p> : null}
      {!isOperator ? (
        <p className="hint">{t("connect.control.other")}</p>
      ) : view.stage === "board" ? (
        <>
          <p className="hint">{t("connect.r.pick")}</p>
          <div className="remote-board">
            {quiz.themes.map((theme, ti) => (
              <div key={ti} className="remote-theme">
                <span className="remote-theme-name">{theme.name}</span>
                {theme.questions.map((_q, qi) => (
                  <button
                    key={qi}
                    type="button"
                    className="button button-secondary"
                    data-testid={`remote-tile-${ti}-${qi}`}
                    disabled={off || view.answered.includes(`${ti}:${qi}`)}
                    onClick={act({ type: "select_question", theme: ti, question: qi })}
                  >
                    {(qi + 1) * 100}
                  </button>
                ))}
              </div>
            ))}
          </div>
          <Button variant="ghost" disabled={off} onClick={act({ type: "finish_early" })}>
            {t("connect.r.finish")}
          </Button>
          {/* The verdict may already be gone (auto-return): undo must still be reachable. */}
          {snap.priv?.canUndo ? (
            <Button
              variant="ghost"
              data-testid="remote-undo"
              disabled={off}
              onClick={act({ type: "undo" })}
            >
              {t("connect.r.undo")}
            </Button>
          ) : null}
        </>
      ) : view.stage === "question" && open ? (
        <>
          <p className="remote-question" data-testid="remote-question">
            {open.text}
          </p>
          <p className="remote-private">
            <strong>{t("connect.r.answer")}: </strong>
            <span data-testid="remote-answer">{answer}</span>
          </p>
          {open.notes ? (
            <p className="remote-private">
              <strong>{t("connect.r.notes")}: </strong>
              {open.notes}
            </p>
          ) : null}
          <div className="connect-actions">
            {!view.reveal ? (
              <Button
                data-testid="remote-reveal"
                disabled={off}
                onClick={act({ type: "reveal_answer" })}
              >
                {t("connect.r.reveal")}
              </Button>
            ) : null}
            <Button
              variant="success"
              data-testid="remote-correct"
              disabled={off}
              onClick={act({ type: "award_points", correct: true, ...arm })}
            >
              {t("connect.r.correct")}
            </Button>
            <Button
              variant="danger"
              data-testid="remote-wrong"
              disabled={off}
              onClick={act({ type: "award_points", correct: false, ...arm })}
            >
              {t("connect.r.wrong")}
            </Button>
          </div>
          <div className="connect-actions">
            <Button
              variant="ghost"
              disabled={off}
              onClick={act({ type: "start_timer", seconds: 30 })}
            >
              {t("connect.r.timer")}
            </Button>
            <Button variant="ghost" disabled={off} onClick={act({ type: "pause_timer" })}>
              {t("connect.r.pause")}
            </Button>
            <Button variant="ghost" disabled={off} onClick={act({ type: "cancel_question" })}>
              {t("connect.r.cancel")}
            </Button>
          </div>
        </>
      ) : view.stage === "verdict" ? (
        <div className="connect-actions">
          <Button
            variant="primary"
            data-testid="remote-continue"
            disabled={off}
            onClick={act({ type: "continue" })}
          >
            {t("connect.r.continue")}
          </Button>
          {typeof view.verdict?.returnAt === "number" ? (
            <Button
              variant="ghost"
              data-testid="remote-hold"
              disabled={off}
              onClick={act({ type: "hold_verdict" })}
            >
              {t("verdict.hold")}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            data-testid="remote-undo"
            disabled={off || !snap.priv?.canUndo}
            onClick={act({ type: "undo" })}
          >
            {t("connect.r.undo")}
          </Button>
        </div>
      ) : (
        <p className="hint">{t("connect.r.resultsHint")}</p>
      )}
    </div>
  );
}
