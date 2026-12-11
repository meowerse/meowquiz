/*
  Minimal static server for Playwright. It serves the production build with the
  same security headers as production, so CSP violations fail locally: no CDN
  fonts, no remote scripts, no hidden third-party requests.
*/
import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";

// DIST_DIR lets the update e2e serve a build it swaps at runtime.
const root = normalize(process.env.DIST_DIR ?? join(import.meta.dir, "../dist"));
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

// Mirrors Cloudflare's _headers: every rule whose pattern matches adds its headers.
const rules: { pattern: RegExp; headers: Record<string, string> }[] = [];
try {
  for (const line of readFileSync(headersFile, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      const source = trimmed.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      rules.push({ pattern: new RegExp(`^${source}$`), headers: {} });
      continue;
    }
    const index = trimmed.indexOf(":");
    const rule = rules.at(-1);
    if (index > 0 && rule)
      rule.headers[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
} catch {
  rules.push({ pattern: /^.*$/, headers: { "Content-Security-Policy": "default-src 'self'" } });
}

// Mirrors public/_redirects: `from to 200` rewrites (the only kind used) serve `to` in place.
const rewrites: { pattern: RegExp; to: string }[] = [];
try {
  for (const line of readFileSync(join(import.meta.dir, "../public/_redirects"), "utf8").split(
    "\n",
  )) {
    const [from, to, status] = line.trim().split(/\s+/);
    if (!from || from.startsWith("#") || status !== "200" || !to) continue;
    const source = from.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".+");
    rewrites.push({ pattern: new RegExp(`^${source}$`), to });
  }
} catch {
  // no _redirects: no SPA routes
}

function headersFor(pathname: string): Record<string, string> {
  // Cloudflare's default for static assets without a Cache-Control rule.
  const headers: Record<string, string> = { "Cache-Control": "public, max-age=0, must-revalidate" };
  for (const rule of rules) if (rule.pattern.test(pathname)) Object.assign(headers, rule.headers);
  return headers;
}

// Test hook (library e2e): a module answering /api/* and /__e2e/* in-process; null = not handled.
const api = process.env.MQ_API_MODULE
  ? ((await import(process.env.MQ_API_MODULE)) as {
      handle(request: Request): Promise<Response | null>;
    })
  : null;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const handled = await api?.handle(request);
    if (handled) return handled;
    const url = new URL(request.url);
    const requested = decodeURIComponent(url.pathname);
    const headers = headersFor(requested);
    // Production uses html_handling "drop-trailing-slash": /x.html -> 307 /x, /x serves x.html.
    if (requested.endsWith(".html")) {
      const target = requested === "/index.html" ? "/" : requested.slice(0, -5);
      return new Response(null, {
        status: 307,
        headers: { ...headers, Location: target + url.search },
      });
    }
    const rewrite = rewrites.find((rule) => rule.pattern.test(requested));
    const served = rewrite ? rewrite.to : requested;
    let file = normalize(join(root, served === "/" ? "index.html" : served));
    if (!file.startsWith(root)) return new Response("forbidden", { status: 403 });
    if (!extname(file)) file += ".html";
    try {
      let body: ArrayBuffer | string = await Bun.file(file).arrayBuffer();
      // Test hook (update e2e): a cookie makes /sw.js look like the next deploy's worker.
      if (requested === "/sw.js" && request.headers.get("cookie")?.includes("mq-next-sw=1"))
        body = new TextDecoder().decode(body).replace(/meowquiz-([0-9a-f]+)/, "meowquiz-$1next");
      return new Response(body, {
        headers: { ...headers, "Content-Type": MIME[extname(file)] ?? "application/octet-stream" },
      });
    } catch {
      // not_found_handling "none": unknown paths are a real 404, never index.html.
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
