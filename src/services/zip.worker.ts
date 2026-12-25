import { unzipSync, zipSync, type Zippable } from "fflate";

export type ZipJob = { zip: Zippable } | { unzip: Uint8Array };

/** The whole job runs here, so a large archive never blocks the page. */
self.addEventListener("message", ({ data }: MessageEvent<ZipJob>) => {
  try {
    const out = "zip" in data ? zipSync(data.zip, { level: 6 }) : unzipSync(data.unzip);
    const views = out instanceof Uint8Array ? [out] : Object.values(out);
    postMessage(
      { out },
      { transfer: [...new Set(views.map((view) => view.buffer as ArrayBuffer))] },
    );
  } catch (error) {
    postMessage({ error: String(error) });
  }
});
