import { setLanguagePref } from "../../i18n";
import { errorText } from "./stored";
import { describe, expect, test } from "bun:test";
import { ApiError, createRoom, definitiveRefusal, newCreateAttempt } from "./api";
import { withAppearance } from "../../core/appearance";
import { createDemoQuiz, serializeQuiz } from "../../core/quiz";

describe("create attempt", () => {
  test("a lost answer is retried; only a definitive 4xx spends the attempt", () => {
    for (const status of [0, 401, 408, 429, 500, 503]) {
      expect(definitiveRefusal(new ApiError(status, "X"))).toBe(false);
    }
    for (const status of [400, 403, 409, 413]) {
      expect(definitiveRefusal(new ApiError(status, "X"))).toBe(true);
    }
    expect(definitiveRefusal(new Error("x"))).toBe(false);
  });

  test("MEDIA_MISSING is not final and its missing list survives the wire", async () => {
    expect(definitiveRefusal(new ApiError(409, "MEDIA_MISSING", ["a"]))).toBe(false);
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "MEDIA_MISSING", missing: ["a.webp", 7] }), {
        status: 409,
      })) as unknown as typeof fetch;
    try {
      const auth = { headers: () => ({}) } as unknown as Parameters<typeof createRoom>[0];
      const err = await createRoom(auth, {}, ["A"]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).missing).toEqual(["a.webp"]);
    } finally {
      globalThis.fetch = real;
    }
  });

  test("keys and tokens have the contract's shape and never repeat", () => {
    const a = newCreateAttempt();
    expect(a.key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newCreateAttempt().key).not.toBe(a.key);
  });
});

describe("refusal messages", () => {
  test("ROOM_LIMIT, CONFLICT, PREVIEW_ONLY and ROOMS_PAUSED have their own localized line", () => {
    for (const lang of ["en", "ru"] as const) {
      setLanguagePref(lang);
      const lines = ["ROOM_LIMIT", "CONFLICT", "PREVIEW_ONLY", "ROOMS_PAUSED"].map((code) =>
        errorText(
          new ApiError(code === "ROOMS_PAUSED" ? 503 : code === "PREVIEW_ONLY" ? 403 : 409, code),
        ),
      );
      expect(new Set(lines).size).toBe(4);
      expect(lines).not.toContain(errorText(new Error("x")));
    }
  });
});

describe("quiz look in a room", () => {
  test("createRoom sends the colours and never the background", async () => {
    const quiz = serializeQuiz(
      withAppearance(createDemoQuiz(), {
        themeMode: "dark",
        backgroundColor: "#101828",
        accentColor: "",
        focusColor: "",
        panelOpacity: 0.96,
        background: `${"a".repeat(24)}.mp4`,
        backgroundDim: 0.6,
      }),
    );
    const bodies: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      bodies.push(init.body);
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      const auth = { headers: () => ({}) } as unknown as Parameters<typeof createRoom>[0];
      const retry = newCreateAttempt();
      await createRoom(auth, quiz, ["A"], undefined, retry);
      await createRoom(auth, quiz, ["A"], undefined, retry);
      await createRoom(auth, quiz, ["A"], undefined, retry, false);
    } finally {
      globalThis.fetch = real;
    }
    expect(bodies[0]).toBe(bodies[1] ?? "");
    expect(bodies[0]).toContain("#101828");
    expect(bodies[0]).not.toContain("[[video:");
    expect(bodies[0]).not.toContain("appearance-media");
    expect(bodies[2]).not.toContain("appearance");
  });
});
