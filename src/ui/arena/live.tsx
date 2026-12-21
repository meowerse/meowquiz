import { useEffect, useId, useState } from "react";
import type { ArenaState, ArenaClientFrame } from "../../contracts/arena-transport";
import type { HostCommand, ArenaView } from "../../contracts/arena";
import { validateNickname } from "../../core/nickname";
import { t, fmtNumber, getLanguage } from "../../i18n";
import { Icon } from "../icons";
import { QrCode } from "../qr-code";

type Send = (frame: ArenaClientFrame) => void;
const id = () => crypto.randomUUID();
export const percent = (value: number | null) =>
  value === null ? "—" : fmtNumber(value, { style: "percent", maximumFractionDigits: 1 });
export const verdict = (value: boolean | null) =>
  value === null ? t("arenaUi.unanswered") : value ? t("arenaUi.correct") : t("arenaUi.incorrect");

function Rename({
  rename,
  player = false,
  busy = false,
}: {
  rename: (nick: string) => void;
  player?: boolean;
  busy?: boolean;
}) {
  const [nick, set] = useState("");
  const errorId = useId();
  const result = validateNickname(nick);
  const invalid = Boolean(nick) && "reason" in result;
  return (
    <form
      className="ar-row"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && "nick" in result) rename(result.nick);
      }}
    >
      <label>
        {t("arenaUi.name")}
        <input
          data-testid={player ? "arena-name" : undefined}
          autoComplete="off"
          maxLength={20}
          value={nick}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <button
        data-testid={player ? "arena-rename" : undefined}
        disabled={busy || "reason" in result}
        aria-busy={busy}
      >
        {busy ? t("arenaUi.renaming") : t("arenaUi.rename")}
      </button>
      {invalid && (
        <p id={errorId} className="field-error">
          {t("arenaUi.badName")}
        </p>
      )}
      {player && <p>{t("arenaUi.privacy")}</p>}
    </form>
  );
}

function Controls({ state, send }: { state: ArenaState; send: Send }) {
  const { view, roster, progress } = state;
  const { phase } = view;
  const command = (action: HostCommand) =>
    send({ t: "cmd", rev: state.rev, epoch: state.epoch, command: action });
  return (
    <>
      <div className="ar-row ar-actions">
        {phase === "lobby" && (
          <button
            className="ar-primary"
            disabled={!view.total}
            data-testid="arena-start"
            onClick={() => command({ t: "arena_start", id: id() })}
          >
            {t("arenaUi.start")}
          </button>
        )}
        {phase === "open" && (
          <button
            className="ar-primary"
            data-testid="arena-reveal"
            onClick={() => command({ t: "arena_reveal", id: id() })}
          >
            {t("arenaUi.reveal")}
          </button>
        )}
        {(phase === "open" || phase === "read") && (
          <button
            data-testid="arena-skip"
            onClick={() => confirm(t("arenaUi.confirm")) && command({ t: "arena_skip", id: id() })}
          >
            {t("arenaUi.skip")}
          </button>
        )}
        {(phase === "reveal" || phase === "leaderboard") && (
          <button
            className="ar-primary"
            data-testid="arena-next"
            onClick={() => command({ t: "arena_next", id: id() })}
          >
            {t("arenaUi.next")}
          </button>
        )}
        {state.viewerCode && (
          <a
            data-testid="arena-viewer"
            href={
              "/arena?viewer=" + encodeURIComponent(state.viewerCode) + "&lang=" + getLanguage()
            }
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("arenaUi.viewer")} ↗
          </a>
        )}
        <button
          data-testid="arena-end"
          onClick={() => confirm(t("arenaUi.confirm")) && command({ t: "arena_end", id: id() })}
        >
          {t("arenaUi.end")}
        </button>
      </div>
      <details>
        <summary>
          {t("arenaUi.advanced")} · {view.total}
        </summary>
        <div className="ar-row">
          <label>
            <input
              type="checkbox"
              checked={view.joiningLocked}
              onChange={(e) => command({ t: "join_lock", locked: e.target.checked, id: id() })}
            />
            {t("arenaUi.lock")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={view.namesLocked}
              onChange={(e) => command({ t: "names_lock", locked: e.target.checked, id: id() })}
            />
            {t("arenaUi.names")}
          </label>
          <button
            onClick={() =>
              confirm(t("arenaUi.confirm")) && command({ t: "names_reset_all", id: id() })
            }
          >
            {t("arenaUi.resetAll")}
          </button>
        </div>
        {roster?.map(({ pid, nick, genNick, points, kicked, locked }) => (
          <details key={pid}>
            <summary>
              {progress?.ids.includes(pid) ? "✓ " : ""}
              {nick} · {points} {kicked ? t("arenaUi.removed") : locked ? "🔒" : ""}
            </summary>
            {!kicked && (
              <>
                <p>
                  {t("arenaUi.generated")} · {genNick}
                </p>
                <Rename
                  rename={(name) => command({ t: "player_rename", pid, id: id(), nick: name })}
                />
                <form
                  className="ar-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    command({
                      t: "adjust_player",
                      pid,
                      id: id(),
                      delta: Number(new FormData(e.currentTarget).get("delta")),
                    });
                  }}
                >
                  <label>
                    {t("arenaUi.delta")}
                    <input required name="delta" type="number" min={-1000000} max={1000000} />
                  </label>
                  <button>{t("arenaUi.adjust")}</button>
                  <button
                    type="button"
                    onClick={() => command({ t: "player_reset_name", pid, id: id() })}
                  >
                    {t("arenaUi.reset")}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      confirm(t("arenaUi.confirm")) && command({ t: "player_kick", pid, id: id() })
                    }
                  >
                    {t("arenaUi.kick")}
                  </button>
                </form>
              </>
            )}
          </details>
        ))}
      </details>
    </>
  );
}
function Lobby({ state }: { state: ArenaState }) {
  const url = location.origin + "/arena?code=" + encodeURIComponent(state.code);
  const [notice, set] = useState("");
  return (
    <div className="ar-columns">
      <div className="ar-stack">
        <h2>{t("arenaUi.code")}</h2>
        <output data-testid="arena-code">{state.code}</output>
        {new TextEncoder().encode(url).length <= 106 && (
          <QrCode text={url} label={t("connect.code.qr")} />
        )}
        <p>{url}</p>
        {state.role !== "viewer" && (
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(url);
                set(t("arenaUi.copied"));
              } catch {
                set(t("arenaUi.error"));
              }
            }}
          >
            {t("arenaUi.copyLink")}
          </button>
        )}
        <span role="status">{notice}</span>
      </div>
      <div className="ar-stack">
        <h2>
          {state.view.joiningLocked ? t("arenaUi.locked") : t("arenaUi.lobby")} · {state.view.total}
          /50
        </h2>
        <div className="ar-row">
          {state.view.lobby?.map((n) => (
            <span className="ar-chip" key={n}>
              {n}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
function Countdown({
  question,
  offset,
  read,
}: {
  question: NonNullable<ArenaView["question"]>;
  offset: number;
  read: boolean;
}) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => set(Date.now()), 200);
    return () => clearInterval(timer);
  }, []);
  const remaining = Math.max(0, (read ? question.startsAt : question.deadline) - now - offset);
  const ratio = Math.min(1, remaining / Math.max(1, question.deadline - question.startsAt));
  return (
    <strong className="ar-clock" role="timer" aria-live="off">
      {!read && (
        <svg viewBox="0 0 40 40" aria-hidden="true">
          <circle cx="20" cy="20" r="17" pathLength="100" strokeDasharray={ratio * 100 + " 100"} />
        </svg>
      )}
      {t("arenaUi.seconds", { n: Math.ceil(remaining / 1000) })}
    </strong>
  );
}

export function Live({
  state,
  send,
  offset,
  pick,
  renaming,
  stored,
}: {
  state: ArenaState;
  send: Send;
  offset: number;
  pick: number | number[] | undefined;
  renaming: boolean;
  stored: boolean;
}) {
  const { view, role } = state;
  const { phase, preset = "competition", question: q, me, leaders } = view;
  const done = phase === "results";
  const received = stored || me?.stored;
  const multi = q?.type === "multi";
  const optionCount = q?.options?.length ?? 0;
  const [selection, setSelection] = useState<number[]>([]);
  useEffect(() => {
    setSelection([]);
  }, [q?.q, phase]);
  const submitted = me?.answer ?? pick;
  const selected = submitted === undefined ? (multi ? selection : undefined) : submitted;
  const isSelected = (index: number): boolean =>
    Array.isArray(selected) ? selected.includes(index) : selected === index;
  return (
    <div className="ar-stack">
      {(role === "owner" || role === "operator") && !done && <Controls state={state} send={send} />}
      <p data-testid="arena-preset">
        {t("arenaUi.preset")} · {t(`arenaUi.${preset}`)}
      </p>
      {me && (
        <div className="ar-row">
          <strong>{me.nick}</strong>
          {me.rank !== undefined && (
            <span>
              {t("arenaUi.rank")} {me.rank} · {t("arenaUi.points")} {me.score}
            </span>
          )}
          {me.accuracy !== undefined && (
            <span>
              {t("arenaUi.accuracy")} {percent(me.accuracy)}
            </span>
          )}
        </div>
      )}
      {phase === "lobby" &&
        (me ? (
          <>
            <h2>{t("arenaUi.waiting")}</h2>
            {!me.locked && (
              <Rename
                player
                busy={renaming}
                rename={(nick) => send({ t: "rename", nick, id: id() })}
              />
            )}
          </>
        ) : (
          <Lobby state={state} />
        ))}
      {q && (
        <>
          <div className="ar-row">
            <strong>
              {q.number} / {view.count}
            </strong>
            <span>{t("arenaUi.answered", { n: q.answered, total: view.total })}</span>
            {phase !== "reveal" && (
              <Countdown key={q.q + phase} question={q} offset={offset} read={phase === "read"} />
            )}
          </div>
          <h2 data-testid="arena-question">{q.text}</h2>
          <div role="status">
            {phase === "read" ? (
              t("arenaUi.reading")
            ) : phase === "reveal" ? (
              me?.correct === undefined ? (
                t("arenaUi.closed")
              ) : (
                verdict(me.correct) + " +" + me.points
              )
            ) : me && !me.eligible ? (
              <strong data-testid="arena-wait-next">{t("arenaUi.waitNext")}</strong>
            ) : received ? (
              <strong data-testid="arena-stored">{t("arenaUi.stored")}</strong>
            ) : pick !== undefined ? (
              t("arenaUi.awaiting")
            ) : me ? (
              <>
                {t("arenaUi.open")}
                {multi ? <small> · {t("arenaUi.multiHint")}</small> : null}
              </>
            ) : null}
          </div>
          <div
            className="ar-options"
            data-dense={optionCount >= 5 ? "" : undefined}
            data-count={optionCount}
          >
            {q.options?.map((option, i) => {
              const correct =
                q.type === "multi" ? q.correctIndexes?.includes(i) === true : q.correctIndex === i;
              const picked = isSelected(i);
              const content = (
                <>
                  {(q.letters || me) && <b>{String.fromCharCode(65 + i)}</b>}
                  <span>{option}</span>
                  {correct && (
                    <strong className="ar-option-verdict is-correct">
                      <Icon name="check" size={18} />
                      <span className="visually-hidden">{t("arenaUi.correct")}</span>
                    </strong>
                  )}
                  {!correct && picked && phase === "reveal" && (
                    <strong className="ar-option-verdict is-wrong">
                      <Icon name="x" size={18} />
                      <span className="visually-hidden">{t("arenaUi.incorrect")}</span>
                    </strong>
                  )}
                  {picked && (
                    <small className="ar-option-picked">
                      <span className="visually-hidden">{t("arenaUi.selected")}</span>
                    </small>
                  )}
                  {q.distribution && (
                    <span className="ar-option-dist">
                      <progress value={q.distribution[i]} max={view.total || 1} />
                      {q.distribution[i]}
                    </span>
                  )}
                </>
              );
              return me?.eligible && phase === "open" ? (
                <button
                  key={i}
                  data-testid={"arena-option-" + i}
                  className="ar-option"
                  aria-pressed={picked}
                  disabled={received || pick !== undefined}
                  onClick={() => {
                    if (multi) {
                      setSelection((current) =>
                        current.includes(i)
                          ? current.filter((item) => item !== i)
                          : [...current, i].toSorted((a, b) => a - b),
                      );
                    } else {
                      send({ t: "answer", id: id(), r: i, q: q.q });
                    }
                  }}
                >
                  {content}
                </button>
              ) : (
                <div className="ar-option" key={i} data-correct={correct}>
                  {content}
                </div>
              );
            })}
          </div>
          {multi && me?.eligible && phase === "open" && !received && pick === undefined ? (
            <button
              className="ar-primary"
              data-testid="arena-submit"
              disabled={selection.length === 0}
              onClick={() =>
                send({ t: "answer", id: id(), r: selection.toSorted((a, b) => a - b), q: q.q })
              }
            >
              {t("arenaUi.submit")}
            </button>
          ) : null}
        </>
      )}
      {done && <h2>{t("arenaUi.final")}</h2>}
      {leaders && (
        <section className="ar-stack">
          <h2>{t("arenaUi.leaders")}</h2>
          {leaders.map((p, i) => (
            <div className={done && i < 3 ? "ar-row ar-podium" : "ar-row"} key={i}>
              <strong>#{p.rank}</strong>
              <span>{p.nick}</span>
              <b>{p.points}</b>
              {!!p.movement && (
                <span>
                  {p.movement > 0 ? "↑" : "↓"}
                  {Math.abs(p.movement)}
                </span>
              )}
            </div>
          ))}
        </section>
      )}
      {me?.detail &&
        Object.entries(me.detail).map(([key, value]) => (
          <p key={key}>
            {t("arenaUi.question")} {Number(key.slice(1)) + 1} · {verdict(value)}
          </p>
        ))}
    </div>
  );
}
