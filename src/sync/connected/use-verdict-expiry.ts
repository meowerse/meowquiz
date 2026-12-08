import { useEffect, useState } from "react";
import type { SessionView } from "../../contracts/session";
import { expireVerdict } from "./frames";

/** Re-renders at the verdict's `returnAt` so the board returns on every client without a message. */
export function useVerdictExpiry(view: SessionView | null): SessionView | null {
  const [now, setNow] = useState(() => Date.now());
  const returnAt = view?.verdict?.returnAt ?? null;
  useEffect(() => {
    if (returnAt === null) return undefined;
    const id = globalThis.setTimeout(
      () => setNow(Date.now()),
      Math.max(0, returnAt - Date.now()) + 5,
    );
    return () => globalThis.clearTimeout(id);
  }, [returnAt]);
  return view ? expireVerdict(view, Math.max(now, Date.now())) : null;
}
