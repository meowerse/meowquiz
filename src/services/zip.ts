import { unzipSync, zipSync, type Unzipped, type Zippable } from "fflate";
import type { ZipJob } from "./zip.worker";
import { t } from "../i18n";

/** The worker itself failed (not loaded, unreadable reply): says nothing about the archive. */
export class ZipWorkerError extends Error {}

/**
 * fflate's sync calls in our own same-origin worker: its async API starts `blob:` workers,
 * which the CSP refuses. Without `Worker` (unit tests) the call runs inline.
 */
function run<T>(job: ZipJob, inline: () => T): Promise<T> {
  if (typeof window === "undefined") return Promise.resolve().then(inline);
  let worker: Worker | undefined;
  return new Promise<T>((resolve, reject) => {
    const fail = (cause: unknown): void =>
      reject(new ZipWorkerError(t("err.actionFailed"), { cause }));
    try {
      worker = new Worker(new URL("./zip.worker.ts", import.meta.url), { type: "module" });
      worker.addEventListener("message", ({ data }: MessageEvent<{ out: T } | { error: string }>) =>
        "error" in data
          ? reject(new Error(t("err.actionFailed"), { cause: data.error }))
          : resolve(data.out),
      );
      // A script that fails to load fires a plain Event: there is no message to show.
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", fail);
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- a Worker takes no origin
      worker.postMessage(job);
    } catch (error) {
      fail(error);
    }
  }).finally(() => worker?.terminate());
}

export const zipOff = (entries: Zippable): Promise<Uint8Array> =>
  run({ zip: entries }, () => zipSync(entries, { level: 6 }));

export const unzipOff = (archive: Uint8Array): Promise<Unzipped> =>
  run({ unzip: archive }, () => unzipSync(archive));
