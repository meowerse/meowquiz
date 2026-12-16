import { createContext, useContext, useState, useEffect, type ReactNode } from "react";
import { t, type MsgKey } from "../../i18n";
import { PublicError } from "../../services/public-api";
import { Button } from "../components";
export const SignInContext = createContext<(fresh: boolean) => void>(() => {});
const errors: Record<string, MsgKey> = {
  NOT_FOUND: "pub.gone",
  PUBLICATION_GONE: "pub.gone",
  FORBIDDEN: "pub.forbidden",
  UNAUTHORIZED: "pub.auth",
  SESSION_ENDED: "pub.auth",
  FRESH_AUTH_REQUIRED: "pub.fresh",
  BANNED: "pub.banned",
  CONFLICT: "pub.conflict",
  RATE_LIMITED: "pub.limit",
  QUOTA: "pub.limit",
  RETRY_LATER: "pub.later",
  MEDIA_NOT_ALLOWED: "pub.media",
  QUIZ_INVALID: "pub.invalid",
  BAD_REQUEST: "pub.bad",
};
function Failure({ error }: { error: unknown }) {
  const key =
    error instanceof PublicError && Object.hasOwn(errors, error.message)
      ? errors[error.message]
      : undefined;
  const signIn = useContext(SignInContext);
  return (
    <div role="alert">
      {t(key ?? "pub.error")}{" "}
      {(key === "pub.auth" || key === "pub.fresh") && (
        <Button onClick={() => signIn(key === "pub.fresh")}>{t("pub.signIn")}</Button>
      )}
    </div>
  );
}

export function Load<T>({
  read,
  children,
}: {
  read: () => Promise<T>;
  children: (value: T, refresh: () => void) => ReactNode;
}) {
  const [attempt, retry] = useState(0);
  const [state, set] = useState<{ value: T } | { error: unknown } | null>(null);
  // Each resource gets a new key when its request parameters change.
  const [load] = useState(() => read);
  useEffect(() => {
    let active = true;
    Promise.resolve()
      .then(load)
      .then(
        (value) => {
          if (active) set({ value });
        },
        (error) => {
          if (active) set({ error });
        },
      );
    return () => {
      active = false;
    };
  }, [attempt, load]);
  const refresh = () => {
    set(null);
    retry((a) => a + 1);
  };
  if (!state) return <p role="status">{t("pub.loading")}</p>;
  if ("error" in state)
    return (
      <>
        <Failure error={state.error} />
        <Button onClick={refresh}>{t("pub.retry")}</Button>
      </>
    );
  return children(state.value, refresh);
}

export function Action({
  children,
  done,
}: {
  children: (run: (fn: () => Promise<unknown>) => void) => ReactNode;
  done?: MsgKey;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<unknown>(null);
  const [saved, save] = useState(false);
  async function run(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    fail(null);
    save(false);
    try {
      await fn();
      save(true);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset className="pub-stack" disabled={busy}>
      {children(run)}
      {busy && <span role="status">{t("pub.loading")}</span>}
      {error !== null && <Failure error={error} />}
      {done && saved && <span role="status">{t(done)}</span>}
    </fieldset>
  );
}
