import { lazy, Suspense, useState, useEffect } from "react";
import type { Quiz } from "../contracts/quiz";
import type { QuizLibrary } from "../services/library";
import { HOME, nav } from "./navigation-react";
import { t } from "../i18n";

const Arena = __MQ_ARENA__
  ? lazy(() => import("./arena").then((m) => ({ default: m.ArenaScreen })))
  : () => null;

type Props =
  | { mode: "join" | "viewer"; code: string }
  | { mode: "host"; library: QuizLibrary; selectedId: string };

export function ArenaEntry(props: Props) {
  // Pin the chosen document once. A background sync must never switch the host's quiz mid-room.
  const [selection] = useState(() => (props.mode === "host" && props.selectedId ? props : null));
  const [quiz, setQuiz] = useState<Quiz | null | undefined>(selection ? undefined : null);
  useEffect(() => {
    if (!selection) return;
    let active = true;
    const finish = (value: Quiz | null) => {
      if (active) setQuiz(value);
    };
    void selection.library.load(selection.selectedId).then(finish, () => finish(null));
    return () => {
      active = false;
    };
  }, [selection]);
  const loading = (
    <main className="app app-loading" aria-busy="true">
      {t("arenaUi.title")}
    </main>
  );
  if (quiz === undefined) return loading;
  return (
    <Suspense fallback={loading}>
      <Arena
        quiz={quiz}
        mode={props.mode}
        code={props.mode === "host" ? "" : props.code}
        onClose={() => nav.back(HOME)}
      />
    </Suspense>
  );
}
