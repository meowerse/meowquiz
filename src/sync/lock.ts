import { useEffect, useState } from "react";

const HOST_LOCK = "meowquiz-host";

/**
 * One operator tab per origin may host: a second one would fight for the
 * projector and overwrite the same saved files. The loser waits in the lock
 * queue and is promoted when the first tab closes. No Web Locks API means no
 * guard (old webview): behave as before.
 */
export function useHostLock(): "pending" | "held" | "other" {
  const locks = globalThis.navigator?.locks as LockManager | undefined;
  const [state, setState] = useState<"pending" | "held" | "other">(locks ? "pending" : "held");

  useEffect(() => {
    if (!locks) return undefined;
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const abort = new AbortController();
    let done = false;
    const take = (): Promise<void> => {
      if (done) return Promise.resolve();
      setState("held");
      return hold;
    };
    void locks.request(HOST_LOCK, { ifAvailable: true }, (lock) => {
      if (lock) return take();
      setState("other");
      return locks.request(HOST_LOCK, { signal: abort.signal }, take).catch(() => undefined);
    });
    return () => {
      done = true;
      abort.abort();
      release();
    };
  }, [locks]);

  return state;
}
