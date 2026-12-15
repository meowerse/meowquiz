import { useEffect, useRef, useState } from "react";
import type { Quiz } from "../../contracts/quiz";
import { settingsSchema, type ResultsSnapshot } from "../../contracts/arena";
import { arenaDefaults } from "../../core/arena";
import { enDemoQuiz, ruDemoQuiz } from "../../core/demo-quiz";
import { serializeQuiz, validateQuiz } from "../../core/quiz";
import { parseSnapshot } from "../../core/results";
import { imageRefs } from "../../core/rich-text";
import { fmtDate, getLanguage, t } from "../../i18n";
import { createArena, readSeat, type Seat } from "../../services/arena-client";
import { listResults, readResults, removeResults } from "../../services/arena-results";
import {
  ApiError,
  definitiveRefusal,
  joinOwnRoom,
  newCreateAttempt,
  ownedRooms,
} from "../../sync/connected/api";
import { currentAuth, loadSession, login, signInSynthetic } from "../../sync/connected/session";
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
  const attempt = useRef<ReturnType<typeof newCreateAttempt> | null>(null);
  const playable =
    quiz &&
    quiz.schema === 2 &&
    !validateQuiz(quiz).length &&
    quiz.themes.every((theme) => theme.questions.every((q) => q.type === "choice")) &&
    !imageRefs(JSON.stringify(quiz)).length;
  const [useDemo, setDemo] = useState(!playable);
  const sample = demo();
  const selected = playable && !useDemo ? quiz : sample;
  const key = "host:" + auth?.sub;
  const resume = auth && readSeat(key);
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
        setExpired(true);
        setAuth(null);
      }
      setError(
        e instanceof ApiError && e.code === "ROOM_LIMIT"
          ? t("arenaUi.roomLimit")
          : t("arenaUi.error"),
      );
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
      enter(
        await createArena(
          auth,
          { quiz: serializeQuiz(selected), settings: chosen, createKey: retry.key },
          retry.token,
        ),
        key,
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
          {t("arenaUi.title")} · {t("arenaUi.questions")}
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
        <div className="ar-row">
          {(["competition", "assessment"] as const).map((p) => (
            <button
              type="button"
              key={p}
              aria-pressed={settings.preset === p}
              onClick={() => set(arenaDefaults(p))}
            >
              {t(`arenaUi.${p}`)}
            </button>
          ))}
        </div>
        <p>{settings.preset === "competition" ? t("arenaUi.competitive") : t("arenaUi.assess")}</p>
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
                else if (!(await login(storage, "/arena?host=1"))) throw Error();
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
              <button data-testid="arena-resume" onClick={() => enter(resume, key)}>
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
              <button
                disabled={busy}
                key={id}
                onClick={() =>
                  void run(async () => enter(await joinOwnRoom(auth, id, "arena"), key))
                }
              >
                {t("arenaUi.room")} · {id}
              </button>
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
          <label>
            {t("arenaUi.import")}
            <input
              type="file"
              accept=".json"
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
          </label>
        </section>
      </aside>
    </div>
  );
}
