import { describe, expect, test } from "bun:test";
import { CAPABILITY_HEADER, WRITER_CAPABILITIES } from "../contracts/quiz";
import { createHttpApi } from "./library-api";

describe("library api", () => {
  test("every quiz commit declares the writer capabilities", async () => {
    let sent: Headers | null = null;
    const api = createHttpApi(async (_url, init) => {
      sent = new Headers(init?.headers);
      return Response.json({ head: { uid: "u", rev: 1, hash: "h", deleted: false } });
    });
    await api.put("q_x", "gen", { baseRev: 0, hash: "h", doc: {} } as never);
    expect((sent as Headers | null)?.get(CAPABILITY_HEADER)).toBe(WRITER_CAPABILITIES.join(","));
  });
});
