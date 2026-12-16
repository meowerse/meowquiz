import { cpus, totalmem } from "node:os";
import { chromium } from "@playwright/test";
import type { BenchmarkResult } from "../e2e/durability-harness";

const arg = process.argv.find((value) => value.startsWith("--samples="));
const sampleCount = arg ? Number(arg.slice("--samples=".length)) : 50;
if (!Number.isInteger(sampleCount) || sampleCount < 1) throw new Error("invalid --samples value");
const batchArg = process.argv.find((value) => value.startsWith("--batch="));
const batchSize = batchArg ? Number(batchArg.slice("--batch=".length)) : 25;
if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("invalid --batch value");

const build = await Bun.build({
  entrypoints: ["e2e/durability-harness.ts"],
  target: "browser",
  format: "esm",
});
if (!build.success) {
  for (const log of build.logs) console.error(log);
  throw new Error("harness bundle failed");
}
const harness = await build.outputs[0]?.text();
if (!harness) throw new Error("harness bundle empty");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/harness.js") {
      return new Response(harness, {
        headers: { "Content-Type": "text/javascript; charset=utf-8" },
      });
    }
    return new Response("<!doctype html><html><body></body></html>", {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
});

let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/`);
  const result = await page.evaluate(
    async ({ samples, batch, harnessUrl }) => {
      const module = (await import(harnessUrl)) as {
        benchmark: (options: { samples: number; batch: number }) => Promise<BenchmarkResult>;
      };
      return module.benchmark({ samples, batch });
    },
    { samples: sampleCount, batch: batchSize, harnessUrl: "/harness.js" },
  );
  const environment = await page.evaluate(() => {
    const nav = navigator as Navigator & { deviceMemory?: number };
    return {
      userAgent: nav.userAgent,
      platform: nav.platform,
      hardwareConcurrency: nav.hardwareConcurrency,
      deviceMemoryGb: nav.deviceMemory ?? null,
    };
  });
  console.log(
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        host: {
          platform: process.platform,
          arch: process.arch,
          cpu: cpus()[0]?.model ?? null,
          memoryGb: Number((totalmem() / 1024 ** 3).toFixed(1)),
          bun: Bun.version,
        },
        browser: { version: browser.version() },
        page: environment,
        method: {
          batch: `each measured sample runs ${result.batch} sequential operations and divides the elapsed time by ${result.batch}`,
          median: "average of the two middle sorted samples for even n",
          p95: "nearest-rank (sorted[ceil(0.95*n)-1])",
          warmupBatches: result.warmup,
          measuredSamples: result.samples,
        },
        result,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server.stop(true);
}
