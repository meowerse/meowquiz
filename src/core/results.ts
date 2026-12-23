import { resultsSchema, type ResultsSnapshot } from "../contracts/arena";
import { parseRichText } from "./rich-text";
import { cleanText } from "./text";

type SnapshotInput = Omit<ResultsSnapshot, "format" | "version">;
function excerpt(value: string) {
  return cleanText(
    parseRichText(value)
      .map((run) => (run.kind === "text" ? run.text : `[${run.kind}]`))
      .join(""),
  );
}
export function buildSnapshot(input: SnapshotInput): ResultsSnapshot {
  return resultsSchema.parse({
    ...input,
    format: "meowquiz-results",
    version: 1,
    quiz: {
      ...input.quiz,
      title: excerpt(input.quiz.title),
      questions: input.quiz.questions.map((q) => ({
        ...q,
        text: excerpt(q.text),
        options: q.options.map(excerpt),
      })),
    },
  });
}
export function parseSnapshot(json: string) {
  if (json.length > 2000000 || new TextEncoder().encode(json).length > 2000000)
    throw new RangeError("snapshot size");
  return resultsSchema.parse(JSON.parse(json));
}

export function ranked<T extends { points: number; nick: string; correct: number }>(
  rows: T[],
  language: string,
) {
  const collator = new Intl.Collator(language);
  const sorted = rows.toSorted(
    (a, b) => b.points - a.points || b.correct - a.correct || collator.compare(a.nick, b.nick),
  );
  let rank = 0;
  return sorted.map((row, i) => {
    if (row.points !== sorted[i - 1]?.points) rank = i + 1;
    return { ...row, rank };
  });
}

type Question = ResultsSnapshot["quiz"]["questions"][number];
type SummaryInput = Omit<ResultsSnapshot, "quiz"> & {
  quiz: { title: string; questions: (Question | { type: "poll"; qKey: string })[] };
};
function mean(values: number[]) {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}
function seconds(ms: number[]) {
  const avg = mean(ms);
  return avg === null ? null : Math.round(avg / 100) / 10;
}
export function summarize(snapshot: SummaryInput) {
  const { quiz, participants, answers, adjustments, settings } = snapshot;
  const questions = quiz.questions.flatMap((q, i) => {
    if (q.type === "poll" || snapshot.skipped.includes(q.qKey)) return [];
    const present = participants.filter(
      (p) => p.firstQ <= i && (p.leftQ === null || p.leftQ > i),
    ).length;
    const entries = Object.values(answers[q.qKey] ?? {});
    const distribution: number[] = q.options.map(() => 0);
    for (const [stored] of entries) {
      for (const index of Array.isArray(stored) ? stored : [stored]) {
        distribution[index] = (distribution[index] ?? 0) + 1;
      }
    }
    const times = entries.map((a) => a[1]);
    return [
      {
        ...q,
        i,
        present,
        distribution,
        unanswered: present - entries.length,
        correctRate: present ? entries.filter((a) => a[3]).length / present : null,
        avgSeconds: seconds(times),
        avgMs: mean(times),
      },
    ];
  });
  const players = ranked(
    participants.map((p) => {
      const detail = questions
        .filter((q) => q.i >= p.firstQ && (p.leftQ === null || q.i < p.leftQ))
        .map((q) => {
          const answer = answers[q.qKey]?.[p.pid];
          return {
            qKey: q.qKey,
            index: answer?.[0] ?? null,
            correct: answer?.[3] ?? null,
            points: answer?.[2] ?? 0,
            elapsedMs: answer?.[1] ?? null,
          };
        });
      const asked = detail.length;
      const correct = detail.filter((d) => d.correct).length;
      const times = detail.flatMap((d) => (d.elapsedMs === null ? [] : [d.elapsedMs]));
      return {
        ...p,
        detail,
        asked,
        correct,
        incorrect: times.length - correct,
        unanswered: asked - times.length,
        accuracy: asked ? correct / asked : null,
        avgSeconds: seconds(times),
        adjustments: adjustments.filter((a) => a.pid === p.pid),
      };
    }),
    settings.language,
  );
  const mid = Math.floor(players.length / 2);
  return {
    title: quiz.title,
    startedAt: snapshot.startedAt,
    durationMs: snapshot.startedAt === null ? 0 : snapshot.endedAt - snapshot.startedAt,
    preset: settings.preset,
    endReason: snapshot.endReason,
    participants: players,
    questions,
    meanAccuracy: mean(players.flatMap((p) => (p.accuracy === null ? [] : [p.accuracy]))),
    medianPoints: mean(
      players.slice(Math.floor((players.length - 1) / 2), mid + 1).map((p) => p.points),
    ),
    hardest: questions
      .filter((q) => q.correctRate !== null)
      .toSorted(
        (a, b) => (a.correctRate ?? 0) - (b.correctRate ?? 0) || (b.avgMs ?? 0) - (a.avgMs ?? 0),
      )
      .slice(0, 3),
  };
}
