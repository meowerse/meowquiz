/*
  Minimal static server for Playwright. It serves the production build with the
  same security headers as production, so CSP violations fail locally: no CDN
  fonts, no remote scripts, no hidden third-party requests.
*/
import { readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const root = normalize(join(import.meta.dir, "../dist"));
const headersFile = join(import.meta.dir, "../public/_headers");
const port = Number(process.env.PORT ?? "4173");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

function securityHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  try {
    let active = false;
    for (const line of readFileSync(headersFile, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (!line.startsWith(" ")) {
        active = trimmed === "/*";
        continue;
      }
      if (!active) continue;
      const index = trimmed.indexOf(":");
      if (index < 0) continue;
      headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
    }
  } catch {
    headers["Content-Security-Policy"] = "default-src 'self'";
  }
  headers["Cache-Control"] = "no-store";
  return headers;
}

const headers = securityHeaders();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const url = new URL(request.url);
    const requested = decodeURIComponent(url.pathname);
    let file = normalize(join(root, requested === "/" ? "index.html" : requested));
    if (!file.startsWith(root)) return new Response("forbidden", { status: 403 });
    try {
      if (statSync(file).isDirectory()) file = join(file, "index.html");
    } catch {
      file = join(root, "index.html");
    }
    try {
      const body = await Bun.file(file).arrayBuffer();
      return new Response(body, {
        headers: { ...headers, "Content-Type": MIME[extname(file)] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("not found", { status: 404, headers });
    }
  },
});

console.log(`meowquiz test server on http://127.0.0.1:${server.port}`);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void server.stop(true).finally(() => process.exit(0));
  });
}
