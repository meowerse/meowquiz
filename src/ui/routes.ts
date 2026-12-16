import { isCloudQuizId, isQuizId, legacyQuizRef, URL_SAFE_QUIZ_REF } from "../core/ids";

/**
 * The app's route table: the one place that knows which paths exist. The router, the service
 * worker's navigation map, the e2e/static server and `public/_redirects` all derive from it
 * (tools/routes.test.ts keeps them in step). To add a page (`/discover`, `/quiz/:ref`, `/join`,
 * `/results/:ref`) add a row here, a row to `public/_redirects`, and render it in the host app.
 * Routes carry names and opaque refs only: never titles, questions, answers or team names.
 */
export type RouteName =
  | "home"
  | "arena"
  | "discover"
  | "library"
  | "editor"
  | "setup"
  | "play"
  | "remote";

export interface Route {
  name: RouteName;
  /** Opaque reference (the immutable quiz id when URL-safe; legacy hash otherwise). */
  ref?: string;
}

export const ROUTE_TABLE: readonly { name: RouteName; pattern: string }[] = [
  { name: "home", pattern: "/" },
  { name: "arena", pattern: "/arena" },
  { name: "discover", pattern: "/discover" },
  { name: "library", pattern: "/library" },
  { name: "editor", pattern: "/editor/:ref" },
  { name: "setup", pattern: "/setup" },
  { name: "play", pattern: "/play" },
  { name: "remote", pattern: "/remote" },
];

/** Dedicated HTML entries (viewer.html, remote.html) keep their own page; they are not SPA routes. */
export const ENTRY_ROUTES: readonly RouteName[] = ["remote"];

export function parsePath(pathname: string): Route | null {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  for (const { name, pattern } of ROUTE_TABLE) {
    if (!pattern.includes(":")) {
      if (pattern === clean) return { name };
      continue;
    }
    const prefix = pattern.slice(0, pattern.indexOf(":"));
    if (clean.startsWith(prefix)) {
      const ref = clean.slice(prefix.length);
      // Immutable ids/refs are URL-safe; legacy bookmarks are base36. Anything else is not a route.
      if (URL_SAFE_QUIZ_REF.test(ref)) return { name, ref };
    }
  }
  return null;
}

export function pathOf(route: Route): string {
  if (route.name === "arena" && route.ref === "host") return "/arena?host=1";
  const row = ROUTE_TABLE.find((entry) => entry.name === route.name);
  if (!row) return "/";
  return row.pattern.replace(":ref", encodeURIComponent(route.ref ?? ""));
}

/** Stable route ref: immutable ids/cloud uids directly, legacy title-derived ids as FNV hashes. */
export function quizRef(id: string): string {
  return isQuizId(id) || isCloudQuizId(id) ? id : legacyQuizRef(id);
}

/** Matches a draft/quiz id against either its current ref or a pre-immutable legacy hash link. */
export function quizRefMatches(id: string, ref: string): boolean {
  return quizRef(id) === ref || legacyQuizRef(id) === ref;
}
