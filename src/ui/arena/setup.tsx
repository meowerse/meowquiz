import { useEffect, useId, useRef, useState } from "react";
import type { Quiz } from "../../contracts/quiz";
import { settingsSchema, type ResultsSnapshot } from "../../contracts/arena";
import { arenaDefaults } from "../../core/arena";
import { enDemoQuiz, ruDemoQuiz } from "../../core/demo-quiz";
import { serializeQuiz, validateQuiz } from "../../core/quiz";
import { parseSnapshot } from "../../core/results";
import { hasVideo, imageRefs } from "../../core/rich-text";
import { fmtDate, getLanguage, t } from "../../i18n";
import { createArena, readSeat, rememberSeat, type Seat } from "../../services/arena-client";
import { listResults, readResults, removeResults } from "../../services/arena-results";
import {
  ApiError,
  definitiveRefusal,
  joinOwnRoom,
  newCreateAttempt,
  ownedRooms,
  recoverOwner,
} from "../../sync/connected/api";
import { currentAuth, loadSession, login, signInSynthetic } from "../../sync/connected/session";
import { Button } from "../components";
import { roomQuiz } from "../../core/appearance";
import { useServices } from "../services-context";

function demo() {
  const quiz = getLanguage() === "ru" ? ruDemoQuiz() : enDemoQuiz();
  for (const theme of quiz.themes)
    theme.questions = theme.questions.filter((q) => q.type === "choice");
  return quiz;
}
function defaults() {
  try {
    return settingsSchema.parse(JSON.parse(localStorage.getItem("mq:arena-defaults") ?? "null"));
  } catch {
    return arenaDefaults("competition");
  }
}

export function Setup({
  quiz,
  enter,
  open,
}: {
  quiz: Quiz | null;
  enter: (seat: Seat, key: string) => void;
  open: (s: ResultsSnapshot) => void;
}) {
  const { storage } = useServices();
  const [auth, setAuth] = useState(currentAuth);
  const [expired, setExpired] = useState(false);
  const [settings, set] = useState(defaults);
  const [save, setSave] = useState(false);
  const [rooms, setRooms] = useState<string[]>();
  const [history, setHistory] = useState<Awaited<ReturnType<typeof listResults>>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const presetHelpId = useId();
  const importInput = useRef<HTMLInputElement>(null);
  const attempt = useRef<ReturnType<typeof newCreateAttempt> | null>(null);
  // Arena keeps its own design, so the copy only has to leave the background media behind.
  const room = quiz && roomQuiz(quiz, true);
  const playable =
    quiz &&
    room &&
    !validateQuiz(quiz).length &&
    quiz.themes.every((theme) =>
      theme.questions.every((q) => q.type === "choice" || q.type === "multi"),
    ) &&
    !imageRefs(JSON.stringify(room)).length &&
    !hasVideo(room);
  const [useDemo, setDemo] = useState(!playable);
  const sample = demo();
  const selected = playable && !useDemo ? room : sample;
  const hostKey = (id: string) => `host:${auth?.sub}:${id}`;
  const recentKey = "mq:arena:last:" + auth?.sub;
  function saved(id: string) {
    const seat = readSeat(hostKey(id));
    if (seat?.roomId !== id || !/^[A-Za-z0-9_-]{43}$/.test(seat.token)) return null;
    if (
      seat.expiresAt !== undefined &&
      (!Number.isSafeInteger(seat.expiresAt) || seat.expiresAt <= Date.now())
    ) {
      rememberSeat(hostKey(id), null);
      return null;
    }
    return seat;
  }
  function recent() {
    try {
      const id = sessionStorage.getItem(recentKey);
      return id && saved(id);
    } catch {
      return null;
    }
  }
  const resume = auth && recent();
  function enterHost(seat: Seat) {
    try {
      sessionStorage.setItem(recentKey, seat.roomId);
    } catch {
      // The current connection still works without storage.
    }
    enter(seat, hostKey(seat.roomId));
  }
  async function selectRoom(id: string) {
    if (!auth) return;
    const existing = saved(id);
    if (existing) return enterHost(existing);
    const operator = await joinOwnRoom(auth, id, "arena");
    enterHost(saved(id) ?? operator);
  }
  async function recover(id: string) {
    if (!auth || !confirm(t("arenaUi.revokeConfirm") + "\n" + id)) return;
    const owner = await recoverOwner(auth, id, "arena");
    enterHost({ ...owner, owner: true });
  }
  useEffect(() => {
    let live = true;
    if (!auth && !expired)
      void loadSession(storage)
        .then((found) => {
          if (live && found) setAuth(found);
        })
        .catch(() => {
          if (live) setError(t("arenaUi.error"));
        });
    void listResults(storage)
      .then((rows) => {
        if (live) setHistory(rows);
      })
      .catch(() => {
        if (live) setError(t("arenaUi.error"));
      });
    return () => {
      live = false;
    };
  }, [storage, auth, expired]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setRooms(undefined);
        setExpired(true);
        setAuth(null);
      }
      const code = e instanceof ApiError ? e.code : "";
      if (code === "ROOM_LIMIT") setError(t("arenaUi.roomLimit"));
      else if (code === "ROOM_FULL") setError(t("connect.r.err.ROOM_FULL"));
      else if (code === "FRESH_AUTH_REQUIRED") setError(t("pub.fresh"));
      else setError(t("arenaUi.error"));
    } finally {
      setBusy(false);
    }
  }
  async function create() {
    if (!auth) return;
    const chosen = { ...settings, language: getLanguage() };
    if (save) localStorage.setItem("mq:arena-defaults", JSON.stringify(chosen));
    const retry = (attempt.current ??= newCreateAttempt());
    try {
      enterHost(
        await createArena(
          auth,
          { quiz: serializeQuiz(selected), settings: chosen, createKey: retry.key },
          retry.token,
        ),
      );
    } catch (e) {
      if (definitiveRefusal(e)) attempt.current = null;
      throw e;
    }
  }
  async function remove(ids: string[]) {
    if (!confirm(t("arenaUi.confirm"))) return;
    for (const id of ids) await removeResults(storage, id);
    setHistory(await listResults(storage));
  }
  return (
    <div className="ar-columns">
      <form
        className="ar-card"
        onSubmit={(e) => {
          e.preventDefault();
          void run(create);
        }}
      >
        <h2>{t("arenaUi.settings")}</h2>
        {quiz && !playable && <p>{t("arenaUi.unsupported")}</p>}
        <label>
          {t("arenaUi.quiz")}
          <select
            value={useDemo || !playable ? "demo" : "selected"}
            onChange={(e) => setDemo(e.target.value === "demo")}
          >
            {playable && <option value="selected">{quiz.title}</option>}
            <option value="demo">
              {sample.title} · {t("arenaUi.choice")}
            </option>
          </select>
        </label>
        <fieldset className="ar-preset">
          <legend>{t("arenaUi.preset")}</legend>
          <div className="ar-preset-options">
            {(["competition", "assessment"] as const).map((p) => {
              const helpId = `${presetHelpId}-${p}`;
              return (
                <div className="ar-preset-option" key={p}>
                  <label>
                    <input
                      type="radio"
                      name="arena-preset"
                      value={p}
                      data-testid={`arena-preset-${p}`}
                      checked={settings.preset === p}
                      aria-describedby={helpId}
                      onChange={() => set(arenaDefaults(p))}
                    />
                    {t(`arenaUi.${p}`)}
                  </label>
                  <p id={helpId}>
                    {t(p === "competition" ? "arenaUi.competitive" : "arenaUi.assess")}
                  </p>
                </div>
              );
            })}
          </div>
        </fieldset>
        <div className="ar-row">
          <label>
            {t("arenaUi.timer")}
            <input
              type="number"
              min={1}
              max={300}
              required
              value={settings.timerDuration || ""}
              onChange={(e) => set({ ...settings, timerDuration: Number(e.target.value) })}
            />
          </label>
          <label>
            {t("arenaUi.read")}
            <input
              type="number"
              min={0}
              max={300}
              required
              value={settings.readMs / 1000}
              onChange={(e) => set({ ...settings, readMs: Number(e.target.value) * 1000 })}
            />
          </label>
        </div>
        <details>
          <summary>{t("arenaUi.options")}</summary>
          {(
            [
              "speed",
              "hideNames",
              "showCorrect",
              "showScore",
              "showLeaderboard",
              "showResults",
            ] as const
          ).map((k) => (
            <label key={k}>
              <input
                type="checkbox"
                disabled={k === "speed" && settings.preset === "assessment"}
                checked={settings[k]}
                onChange={(e) => set({ ...settings, [k]: e.target.checked })}
              />
              {t(`arenaUi.${k}`)}
            </label>
          ))}
          <label>
            <input
              type="checkbox"
              checked={settings.names === "locked"}
              onChange={(e) => set({ ...settings, names: e.target.checked ? "locked" : "allow" })}
            />
            {t("arenaUi.names")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={settings.shuffle === "individual"}
              onChange={(e) =>
                set({ ...settings, shuffle: e.target.checked ? "individual" : "shared" })
              }
            />
            {t("arenaUi.individual")}
          </label>
          <label>
            <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
            {t("arenaUi.defaults")}
          </label>
        </details>
        {auth ? (
          <button
            key="create"
            type="submit"
            className="ar-primary"
            data-testid="arena-create"
            disabled={busy}
          >
            {t("arenaUi.create")}
          </button>
        ) : (
          <button
            className="ar-primary"
            type="button"
            data-testid="arena-sign-in"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (__MQ_SYNTHETIC__)
                  setAuth(signInSynthetic(localStorage.getItem("mq:synthetic-sub") ?? "tester"));
                else if (!(await login(storage, "/arena?host=1", expired))) throw Error();
              })
            }
          >
            {t("connect.signIn")}
          </button>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
      <aside className="ar-stack">
        {auth && (
          <section className="ar-card">
            <h2>{t("arenaUi.resume")}</h2>
            {resume && (
              <button data-testid="arena-resume" disabled={busy} onClick={() => enterHost(resume)}>
                {t("arenaUi.resume")} · {resume.roomId.slice(0, 8)}
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => void run(async () => setRooms(await ownedRooms(auth, "arena")))}
            >
              {t("arenaUi.recover")}
            </button>
            {rooms?.length === 0 && <p>{t("arenaUi.empty")}</p>}
            {rooms?.map((id) => (
              <div className="ar-row" key={id}>
                <button disabled={busy} onClick={() => void run(() => selectRoom(id))}>
                  {t("arenaUi.room")} · {id}
                </button>
                <button disabled={busy} onClick={() => void run(() => recover(id))}>
                  {t("arenaUi.recoverOwner")}
                </button>
              </div>
            ))}
          </section>
        )}
        <section className="ar-card">
          <h2>{t("arenaUi.history")}</h2>
          {!history.length && <p>{t("arenaUi.empty")}</p>}
          {history.map((row) => (
            <div className="ar-row" key={row.id}>
              <button
                disabled={!row.title || busy}
                onClick={() => void run(async () => open(await readResults(storage, row.id)))}
              >
                {row.title
                  ? row.title + " · " + fmtDate(row.date) + " · " + row.count
                  : t("arenaUi.error")}
              </button>
              <button disabled={busy} onClick={() => void run(() => remove([row.id]))}>
                {t("arenaUi.delete")}
              </button>
            </div>
          ))}
          {history.length > 0 && (
            <button
              disabled={busy}
              onClick={() => void run(() => remove(history.map((r) => r.id)))}
            >
              {t("arenaUi.deleteAll")}
            </button>
          )}
          <Button
            variant="secondary"
            icon="upload"
            disabled={busy}
            onClick={() => importInput.current?.click()}
          >
            {t("arenaUi.import")}
          </Button>
          <input
            ref={importInput}
            type="file"
            accept=".json"
            className="visually-hidden"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file)
                void run(async () => {
                  if (file.size > 2000000) throw Error();
                  open(parseSnapshot(await file.text()));
                });
            }}
          />
        </section>
      </aside>
    </div>
  );
}
