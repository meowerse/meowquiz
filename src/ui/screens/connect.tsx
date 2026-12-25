import { imageRefs } from "../../core/rich-text";
import { blockedMessage, blockedOnline, textOnly } from "../../services/text-only";
import { roomQuiz } from "../../core/appearance";
import { loadWorkspace } from "../../services/persistence";
import { useEffect, useMemo, useRef, useState } from "react";
import { QUIZ_LIMITS, type Quiz } from "../../contracts/quiz";
import { serializeQuiz } from "../../core/quiz";
import type { GameSession } from "../../core/session";
import { t, tn } from "../../i18n";
import { createHttpApi } from "../../services/library-api";
import { uploadMissingMedia } from "../../sync/connected/media";
import { promotionDeps } from "../../sync/connected/promotion-deps";
import {
  ApiError,
  createRoom,
  definitiveRefusal,
  newCreateAttempt,
  joinOwnRoom,
  joinPrivileged,
  ownedRooms,
  recoverOwner,
  type DeviceCreds,
  type RoomSeed,
} from "../../sync/connected/api";
import {
  beginSignIn,
  currentAuth,
  loadSession,
  signInSynthetic,
  signOut,
  type AuthSession,
  type SignInIntent,
  type SignInReturn,
} from "../../sync/connected/session";
import { hostAvailable } from "../../sync/connected/config";
import { errorText, readStored, writeStored } from "../../sync/connected/stored";
import { isTauri } from "../../services/shell";
import { beginPromotion, runPromotion } from "../../sync/connected/promotion";
import { Button, Card, ConfirmDialog, Field, Notice, Stepper } from "../components";
import { useServices } from "../services-context";

const TEAM_NAME_MAX = 40;

/**
 * Going online: sign in, then either carry the game in progress into a new room, start a fresh
 * one from the selected quiz, or open a game this account already runs. Used by the page below
 * and by the in-game Devices sheet; `onOnline` navigates to /remote once a credential is stored.
 */
export function OnlinePanel({
  quiz,
  game,
  teamCount,
  intent,
  onOnline,
  onPromotion,
}: {
  quiz: Quiz | null;
  /** The game being played (or saved), when there is one. */
  game: GameSession | null;
  teamCount: number;
  /** Set when this page load is the return from Meowerse sign-in. */
  intent: SignInReturn;
  onOnline: () => void;
  /** The promotion record changed (pending/refused): the host re-reads it and leaves the local game. */
  onPromotion?: () => void;
}) {
  const { storage, requestSignOut } = useServices();
  const [auth, setAuth] = useState<AuthSession | null>(currentAuth);
  const [error, setError] = useState<string>(
    intent === "failed"
      ? t("connect.signInFailed")
      : intent === "denied"
        ? t("connect.err.preview")
        : "",
  );
  const [busy, setBusy] = useState(false);
  const [recoverRoom, setRecoverRoom] = useState<string | null>(
    typeof intent === "object" && intent && intent.after === "recover"
      ? (intent.roomId ?? null)
      : null,
  );
  const [owned, setOwned] = useState<string[]>([]);
  const stored = readStored(undefined, auth?.sub);

  // The identity is the BFF cookie session: ask the server who is signed in (once).
  useEffect(() => {
    if (auth || !hostAvailable()) return;
    let live = true;
    void loadSession(storage).then((found) => live && found && setAuth(found));
    return () => {
      live = false;
    };
  }, [auth, storage]);

  // Kept until the room exists or the server refuses for good: a lost answer retries the SAME
  // key and owner token, so it returns the same room instead of claiming a second one.
  // shortcut: not keyed by quiz/teams; a changed body under a kept key is the server's call, tighten if it matters.
  const attempt = useRef<{ key: string; token: string } | null>(null);

  const signedOut = (): void => setAuth(null);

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

  const adopt = (creds: DeviceCreds): void => {
    writeStored({ ...creds, createdAt: Date.now(), ...(auth ? { sub: auth.sub } : {}) });
    onOnline();
  };

  // The account's other games (a second phone, a lost device) are one tap away.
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
    void beginSignIn(storage, next, fresh).then(
      (ok) => !ok && setError(t("library.signOutPending")),
    );
  };

  const promote = (running: GameSession): Promise<void> =>
    guard(async () => {
      if (!auth) return;
      await beginPromotion(storage, running);
      onPromotion?.(); // the local game is read-only from here on
      try {
        const result = await runPromotion(promotionDeps(auth, storage));
        if (result.kind === "transferred") onOnline();
        else if (result.kind === "changed") setError(t("promo.changed"));
        else throw result.error;
      } finally {
        onPromotion?.(); // every outcome re-reads the record: refused/changed clear it, pending keeps it
      }
    });

  let body;
  if (isTauri()) body = <Notice inline message={t("connect.desktop")} />;
  else if (!hostAvailable()) body = <Notice inline message={t("connect.unavailable")} />;
  else if (stored) {
    body = (
      <Card>
        <h3 className="section-title">{t("dev.online.have")}</h3>
        <p className="hint">{t("dev.online.haveBody")}</p>
        <Button variant="primary" data-testid="connect-open-remote" onClick={onOnline}>
          {t("dev.online.open")}
        </Button>
      </Card>
    );
  } else if (!auth) {
    body = (
      <Card>
        <h3 className="section-title">{t("dev.online.title")}</h3>
        <p>{t("dev.online.why")}</p>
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
        <GoOnline
          quiz={quiz}
          game={game}
          teamCount={teamCount}
          busy={busy}
          onPromote={game ? () => promote(game) : undefined}
          onCreate={(names, seed) =>
            guard(async () => {
              const source = game?.quiz ?? quiz;
              if (!source) return;
              const kept = (attempt.current ??= newCreateAttempt());
              try {
                const { settings } = await loadWorkspace(storage);
                const send = (): Promise<DeviceCreds> =>
                  createRoom(
                    auth,
                    serializeQuiz(source),
                    names,
                    seed,
                    kept,
                    settings.quizAppearance,
                  );
                let creds: DeviceCreds;
                try {
                  creds = await send();
                } catch (failure) {
                  // MEDIA_MISSING: upload from this device, then the SAME key and owner token again.
                  if (
                    !(failure instanceof ApiError && failure.code === "MEDIA_MISSING") ||
                    !(await uploadMissingMedia(createHttpApi(), storage, source, failure.missing))
                  ) {
                    throw failure;
                  }
                  creds = await send();
                }
                adopt(creds);
                attempt.current = null;
              } catch (failure) {
                if (definitiveRefusal(failure)) attempt.current = null;
                throw failure;
              }
            })
          }
        />
        {owned.length > 0 ? (
          <Card>
            <h3 className="section-title">{t("dev.mine.title")}</h3>
            <p className="hint">{t("dev.mine.body")}</p>
            <ul className="rp-list" data-testid="connect-mine">
              {/* newest first, and only a handful: the list has no titles to tell old games apart */}
              {owned
                .toReversed()
                .slice(0, 5)
                .map((roomId, index) => (
                  <li key={roomId}>
                    <span className="rp-name">{t("dev.mine.item", { n: index + 1 })}</span>
                    <Button
                      variant="secondary"
                      data-testid="connect-mine-join"
                      disabled={busy}
                      onClick={() => void guard(async () => adopt(await joinOwnRoom(auth, roomId)))}
                    >
                      {t("dev.mine.join")}
                    </Button>
                    <Button
                      variant="ghost"
                      data-testid="connect-recover"
                      disabled={busy}
                      onClick={() => signIn(true, { after: "recover", roomId })}
                    >
                      {t("dev.mine.recover")}
                    </Button>
                  </li>
                ))}
            </ul>
          </Card>
        ) : null}
        <JoinCoHost
          busy={busy}
          onJoin={(code) => guard(async () => adopt(await joinPrivileged(auth, code)))}
        />
        <Button
          variant="ghost"
          data-testid="connect-signout"
          onClick={() => {
            if (requestSignOut) requestSignOut(signedOut);
            else void signOut(storage).then(signedOut);
          }}
        >
          {t("connect.signOut")}
        </Button>
      </>
    );
  }

  return (
    <div className="online-panel" data-testid="online-panel">
      {error ? <Notice inline tone="danger" message={error} /> : null}
      {body}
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
    </div>
  );
}

/** The setup page: where a sign-in return lands, and the target of "Set up a game" from /remote. */
export default function ConnectScreen({
  quiz,
  game,
  teamCount,
  intent,
  onBack,
  onOnline,
  onPromotion,
}: {
  quiz: Quiz | null;
  game: GameSession | null;
  teamCount: number;
  intent: SignInReturn;
  onBack: () => void;
  onOnline: () => void;
  onPromotion?: () => void;
}) {
  return (
    <main className="app app-connect" data-testid="connect-screen">
      <header className="toolbar">
        <Button variant="ghost" icon="back" onClick={onBack} data-testid="connect-back">
          {t("team.back")}
        </Button>
        <span className="toolbar-title">{t("dev.online.title")}</span>
      </header>
      <section className="connect-body">
        <p className="hint">{t("connect.offlineNote")}</p>
        <OnlinePanel
          quiz={quiz}
          game={game}
          teamCount={teamCount}
          intent={intent}
          onOnline={onOnline}
          {...(onPromotion ? { onPromotion } : {})}
        />
      </section>
    </main>
  );
}

function GoOnline({
  quiz,
  game,
  teamCount,
  busy,
  onCreate,
  onPromote,
}: {
  quiz: Quiz | null;
  game: GameSession | null;
  teamCount: number;
  busy: boolean;
  onCreate: (names: string[], seed?: RoomSeed) => Promise<void>;
  onPromote: (() => Promise<void>) | undefined;
}) {
  const [confirm, setConfirm] = useState(false);
  const [names, setNames] = useState(() =>
    Array.from({ length: Math.max(QUIZ_LIMITS.minTeams, teamCount) }, (_, i) =>
      t("team.default", { index: i + 1 }),
    ),
  );
  const source = game?.quiz ?? quiz;
  // What the room receives: the quiz without its background media (colours never affect checks).
  const room = useMemo(() => (source ? roomQuiz(source, true) : null), [source]);
  const wire = useMemo(() => (room ? serializeQuiz(room) : null), [room]);
  if (!source || !room || !wire) return <Notice inline message={t("connect.noQuiz")} />;
  if (blockedOnline(room)) return <Notice inline message={blockedMessage(room)} />;
  const count = source.themes.reduce((sum, theme) => sum + theme.questions.length, 0);
  if (game) {
    // The room keeps team names up to 40 characters; refuse instead of silently cutting them.
    const longName = game.teams.some((team) => team.name.length > TEAM_NAME_MAX);
    return (
      <Card>
        <h3 className="section-title">{t("dev.online.title")}</h3>
        <p data-testid="connect-upload-body">
          {t("dev.online.game", {
            title: source.title,
            answered: game.answeredCount,
            total: game.totalQuestions,
          })}
        </p>
        <p className="hint">{t("dev.online.gameHint")}</p>
        {longName ? (
          <Notice inline tone="danger" message={t("dev.online.longName", { max: TEAM_NAME_MAX })} />
        ) : null}
        <Button
          variant="primary"
          data-testid="connect-upload"
          disabled={busy || longName}
          onClick={() => setConfirm(true)}
        >
          {busy ? t("connect.uploading") : t("dev.online.go")}
        </Button>
        <ConfirmDialog
          open={confirm}
          tone="primary"
          title={t("promo.confirm.title")}
          message={t("promo.confirm.message")}
          confirmLabel={t("promo.confirm.ok")}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            void onPromote?.();
          }}
        />
      </Card>
    );
  }
  return (
    <Card>
      <h3 className="section-title">{t("dev.online.fresh")}</h3>
      <p data-testid="connect-upload-body">
        {t("connect.uploadBody", { title: source.title, count: tn("plural.questions", count) })}
        {!textOnly && imageRefs(JSON.stringify(wire)).length
          ? " " + t("connect.uploadImages")
          : null}
      </p>
      <Stepper
        label={t("team.count")}
        value={names.length}
        min={QUIZ_LIMITS.minTeams}
        max={QUIZ_LIMITS.maxTeams}
        onChange={(next) =>
          setNames((current) =>
            Array.from(
              { length: next },
              (_, i) => current[i] ?? t("team.default", { index: i + 1 }),
            ),
          )
        }
      />
      <div className="connect-teams">
        {names.map((name, index) => (
          <Field key={index} label={t("connect.teamLabel", { index: index + 1 })}>
            <input
              className="input"
              data-testid={`connect-team-${index}`}
              value={name}
              maxLength={TEAM_NAME_MAX}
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
        disabled={busy || names.some((n) => !n.trim())}
        onClick={() => void onCreate(names.map((n) => n.trim()))}
      >
        {busy ? t("connect.uploading") : t("dev.online.goFresh")}
      </Button>
    </Card>
  );
}

function JoinCoHost({ busy, onJoin }: { busy: boolean; onJoin: (code: string) => void }) {
  const [code, setCode] = useState("");
  return (
    <Card>
      <h3 className="section-title">{t("connect.join.title")}</h3>
      <form
        className="connect-code-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (code.trim()) onJoin(code.trim().toUpperCase());
        }}
      >
        <Field label={t("connect.join.input")}>
          <input
            className="input"
            data-testid="connect-join-input"
            value={code}
            maxLength={8}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setCode(event.target.value)}
          />
        </Field>
        <Button
          variant="secondary"
          type="submit"
          data-testid="connect-join-go"
          disabled={busy || !code.trim()}
        >
          {t("connect.join.go")}
        </Button>
      </form>
    </Card>
  );
}
