import { unzipSync, zipSync, type Unzipped, type Zippable } from "fflate";
import type { ZipJob } from "./zip.worker";

/**
 * fflate's sync calls in our own same-origin worker: its async API starts `blob:` workers,
 * which the CSP refuses. Without `Worker` (unit tests) the call runs inline.
 */
function run<T>(job: ZipJob, inline: () => T): Promise<T> {
  if (typeof window === "undefined") return Promise.resolve().then(inline);
  const worker = new Worker(new URL("./zip.worker.ts", import.meta.url), { type: "module" });
  return new Promise<T>((resolve, reject) => {
    worker.addEventListener("message", ({ data }: MessageEvent<{ out: T } | { error: string }>) =>
      "error" in data ? reject(new Error(data.error)) : resolve(data.out),
    );
    worker.addEventListener("error", (event) => reject(new Error(event.message)));
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- a Worker takes no origin
    worker.postMessage(job);
  }).finally(() => worker.terminate());
}

export const zipOff = (entries: Zippable): Promise<Uint8Array> =>
  run({ zip: entries }, () => zipSync(entries, { level: 6 }));

export const unzipOff = (archive: Uint8Array): Promise<Unzipped> =>
  run({ unzip: archive }, () => unzipSync(archive));
