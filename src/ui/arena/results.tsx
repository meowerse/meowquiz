import { useMemo, useState } from "react";
import type { ResultsSnapshot } from "../../contracts/arena";
import { csv, exportFilename, tsv } from "../../core/export-cells";
import { summarize } from "../../core/results";
import { fmtDate, getLanguage, t } from "../../i18n";
import { saveResults } from "../../services/arena-results";
import { useServices } from "../services-context";
import { percent, verdict } from "./live";

const columns = [
  "rank",
  "nick",
  "points",
  "correct",
  "incorrect",
  "unanswered",
  "accuracy",
  "avgSeconds",
] as const;
type Column = (typeof columns)[number];
type Table = "participants" | "questions" | "answers";
type Tab = "summary" | "participants" | "questions";
function download(name: string, body: string, type: string) {
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([body], { type }));
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
}
function option(i: number, text: string | undefined) {
  return String.fromCharCode(i + 65) + ". " + text;
}

export function Dashboard({
  snapshot,
  secured,
  secure,
  discard,
}: {
  snapshot: ResultsSnapshot;
  secured: boolean;
  secure: () => void;
  discard: (() => void) | null;
}) {
  const { storage } = useServices();
  const [tab, setTab] = useState<Tab>("summary");
  const [table, setTable] = useState<Table>("participants");
  const [separator, setSeparator] = useState<"," | ";">(() => {
    try {
      const last = localStorage.getItem("mq:arena:separator");
      if (last === ";" || last === ",") return last;
    } catch {
      /* Optional preference. */
    }
    return getLanguage() === "ru" ? ";" : ",";
  });
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [sort, setSort] = useState<Column>("rank");
  const [descending, setDescending] = useState(false);
  const [difficulty, setDifficulty] = useState(false);
  const [pid, setPid] = useState("");
  const summary = useMemo(() => summarize(snapshot), [snapshot]);
  const collator = new Intl.Collator(getLanguage());
  const players = summary.participants.toSorted((a, b) => {
    const x = a[sort],
      y = b[sort];
    const diff = typeof x === "string" ? collator.compare(x, String(y)) : Number(x) - Number(y);
    return (
      (x === null && y !== null ? 1 : y === null && x !== null ? -1 : descending ? -diff : diff) ||
      b.correct - a.correct ||
      collator.compare(a.nick, b.nick)
    );
  });
  const player = players.find((p) => p.pid === pid);
  const questions = difficulty
    ? summary.questions.toSorted(
        (a, b) => (a.correctRate ?? 2) - (b.correctRate ?? 2) || (b.avgMs ?? 0) - (a.avgMs ?? 0),
      )
    : summary.questions;
  const headers = columns.map((k) =>
    t(`arenaUi.${k === "nick" ? "name" : k === "avgSeconds" ? "average" : k}`),
  );
  const cells = (p: (typeof players)[number]) =>
    columns.map((k) => (k === "accuracy" ? percent(p.accuracy) : (p[k] ?? "—")));
  function details(p: (typeof players)[number]) {
    return p.detail.flatMap((d) => {
      const q = summary.questions.find((item) => item.qKey === d.qKey);
      if (!q) return [];
      return [
        [
          p.nick,
          q.i + 1,
          q.text,
          d.index === null ? "—" : option(d.index, q.options[d.index]),
          verdict(d.correct),
          d.points,
          d.elapsedMs === null ? "—" : d.elapsedMs / 1000,
        ],
      ];
    });
  }
  function rows(kind: Table) {
    if (kind === "participants") return [headers, ...players.map(cells)];
    if (kind === "answers")
      return [
        [
          t("arenaUi.name"),
          "#",
          t("arenaUi.question"),
          t("arenaUi.answer"),
          t("arenaUi.correct"),
          t("arenaUi.points"),
          t("arenaUi.time"),
        ],
        ...players.flatMap(details),
      ];
    return [
      [
        "#",
        t("arenaUi.question"),
        t("arenaUi.accuracy"),
        t("arenaUi.unanswered"),
        t("arenaUi.average"),
        t("arenaUi.correct"),
        ..."ABCDEF",
      ],
      ...questions.map((q) => [
        q.i + 1,
        q.text,
        percent(q.correctRate),
        q.unanswered,
        q.avgSeconds ?? "—",
        option(q.correctIndex, q.options[q.correctIndex]),
        ...Array.from({ length: 6 }, (_, i) =>
          i < q.options.length ? q.options[i] + " (" + q.distribution[i] + ")" : "",
        ),
      ]),
    ];
  }
  async function save() {
    try {
      await saveResults(storage, snapshot);
      setSaved(true);
      secure();
      setNotice("");
    } catch {
      setNotice(t("arenaUi.saveFailed"));
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(
        tsv(rows(tab === "questions" ? "questions" : "participants")),
      );
      setNotice(t("arenaUi.copied"));
    } catch {
      setNotice(t("arenaUi.error"));
    }
  }
  const stats = [
    [t("arenaUi.duration"), t("arenaUi.seconds", { n: Math.round(summary.durationMs / 1000) })],
    [t("arenaUi.participants"), players.length],
    [t("arenaUi.questions"), questions.length],
    [t("arenaUi.accuracy"), percent(summary.meanAccuracy)],
    [t("arenaUi.median"), summary.medianPoints ?? "—"],
  ];
  return (
    <article className="ar-stack" data-testid="arena-results" data-individual={!!player}>
      <h2>
        {summary.title} · {t("arenaUi.final")}
      </h2>
      <p>
        {fmtDate(snapshot.startedAt ?? snapshot.endedAt, {
          dateStyle: "medium",
          timeStyle: "short",
        })}{" "}
        · {t(`arenaUi.${summary.preset}`)} ·{" "}
        {t(`arenaUi.${summary.endReason === "close" ? "roomClosed" : summary.endReason}`)}
      </p>
      <div className="ar-card ar-tools">
        <div className="ar-row">
          <button
            className="ar-primary"
            data-testid="arena-save"
            disabled={saved}
            onClick={() => void save()}
          >
            {saved ? t("arenaUi.saved") : t("arenaUi.save")}
          </button>
          <button data-testid="arena-copy" onClick={() => void copy()}>
            {t("arenaUi.copy")}
          </button>
          <select
            aria-label={t("arenaUi.csv")}
            value={table}
            onChange={(e) => setTable(e.target.value as Table)}
          >
            {(["participants", "questions", "answers"] as const).map((k) => (
              <option key={k} value={k}>
                {t(`arenaUi.${k}`)}
              </option>
            ))}
          </select>
          <label>
            {t("arenaUi.separator")}
            <select
              value={separator}
              onChange={(e) => {
                const next = e.target.value === ";" ? ";" : ",";
                setSeparator(next);
                try {
                  localStorage.setItem("mq:arena:separator", next);
                } catch {
                  /* Optional preference. */
                }
              }}
            >
              <option>;</option>
              <option>,</option>
            </select>
          </label>
          <button
            data-testid="arena-csv"
            onClick={() =>
              download(
                exportFilename(summary.title, new Date(snapshot.endedAt), table),
                csv(rows(table), separator),
                "text/csv;charset=utf-8",
              )
            }
          >
            {t("arenaUi.csv")}
          </button>
          <button data-testid="arena-print" onClick={() => window.print()}>
            {player ? t("arenaUi.printPlayer") : t("arenaUi.print")}
          </button>
          <button
            onClick={() => {
              download(snapshot.snapshotId + ".json", JSON.stringify(snapshot), "application/json");
              setDownloaded(true);
            }}
          >
            {t("arenaUi.json")}
          </button>
          {downloaded && !secured && (
            <button onClick={secure}>{t("arenaUi.verifyDownload")}</button>
          )}
          {secured && !saved && <span>{t("arenaUi.downloaded")}</span>}
          {discard && (
            <button onClick={() => confirm(t("arenaUi.confirm")) && discard()}>
              {t("arenaUi.discard")}
            </button>
          )}
        </div>
        <p>
          {t("arenaUi.exportNotice")} {t("arenaUi.savedNotice")}
        </p>
        {notice && <strong role="status">{notice}</strong>}
      </div>
      <nav className="ar-row">
        {(["summary", "participants", "questions"] as const).map((k) => (
          <button
            key={k}
            aria-pressed={!player && tab === k}
            onClick={() => {
              setPid("");
              setTab(k);
              setTable(k === "questions" ? k : "participants");
            }}
          >
            {t(`arenaUi.${k}`)}
          </button>
        ))}
      </nav>
      {player && (
        <section className="ar-card">
          <button onClick={() => setPid("")}>{t("arenaUi.close")}</button>
          <h3>
            {player.nick} · #{player.rank} · {player.points}
          </h3>
          {player.nick !== player.genNick && (
            <p>
              {t("arenaUi.generated")} · {player.genNick}
            </p>
          )}
          {player.kicked && <strong>{t("arenaUi.removed")}</strong>}
          {details(player).map(([, n, text, answer, status, points, time]) => (
            <div key={n} className="ar-item">
              <b>
                {n}. {text}
              </b>
              <p>
                {answer} · {status} · {t("arenaUi.points")} {points} · {t("arenaUi.time")} {time}
              </p>
            </div>
          ))}
          {player.adjustments.map((a, i) => (
            <p key={i}>
              {t("arenaUi.adjust")} {a.delta}
            </p>
          ))}
        </section>
      )}
      <section className="ar-report ar-card" hidden={!!player || tab !== "summary"}>
        <h3>{t("arenaUi.summary")}</h3>
        <div className="ar-stats">
          {stats.map(([name, value]) => (
            <div key={name}>
              <strong>{value}</strong>
              <p>{name}</p>
            </div>
          ))}
        </div>
        <h3>{t("arenaUi.hardest")}</h3>
        {summary.hardest.map((q) => (
          <p key={q.qKey}>
            {q.i + 1}. {q.text} · {percent(q.correctRate)}
          </p>
        ))}
      </section>
      <section className="ar-report ar-card" hidden={!!player || tab !== "participants"}>
        <h3>{t("arenaUi.participants")}</h3>
        <div className="ar-scroll">
          <table>
            <thead>
              <tr>
                {columns.map((k, i) => (
                  <th
                    key={k}
                    aria-sort={k === sort ? (descending ? "descending" : "ascending") : "none"}
                  >
                    <button
                      onClick={() => {
                        setDescending(sort === k && !descending);
                        setSort(k);
                      }}
                    >
                      {headers[i]} {k === sort ? (descending ? "↓" : "↑") : ""}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {players.map((p) => (
                <tr key={p.pid}>
                  {cells(p).map((v, i) => (
                    <td key={i}>
                      {i === 1 ? <button onClick={() => setPid(p.pid)}>{v}</button> : v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="ar-report ar-card" hidden={!!player || tab !== "questions"}>
        <h3>{t("arenaUi.questions")}</h3>
        <button onClick={() => setDifficulty(!difficulty)}>
          {difficulty ? t("arenaUi.order") : t("arenaUi.sort")}
        </button>
        {questions.map((q) => (
          <div key={q.qKey} className="ar-item">
            <h3>
              {q.i + 1}. {q.text}
            </h3>
            <p>
              {t("arenaUi.choice")} · {t("arenaUi.accuracy")} {percent(q.correctRate)} ·{" "}
              {t("arenaUi.unanswered")} {q.unanswered} · {t("arenaUi.average")}{" "}
              {q.avgSeconds ?? "—"}
            </p>
            {q.options.map((value, i) => (
              <div key={i} className="ar-row">
                <span>
                  {option(i, value)} {q.correctIndex === i ? "✓ " + t("arenaUi.correct") : ""}
                </span>
                <progress value={q.distribution[i]} max={q.present || 1} /> {q.distribution[i]}
              </div>
            ))}
          </div>
        ))}
      </section>
    </article>
  );
}
