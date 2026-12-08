import { expect, test } from "bun:test";
import { encodeQr } from "./qr";

const hash = (text: string): string =>
  new Bun.CryptoHasher("sha256")
    .update(
      encodeQr(text)
        .map((row) => row.map((dark) => (dark ? "1" : "0")).join(""))
        .join("\n"),
    )
    .digest("hex");

test("the join-link matrix is stable (decoded once with zbarimg: it reads back the exact URL)", () => {
  expect(hash("https://quiz.alxnko.dev/viewer#join=ABCD2345")).toBe(
    "607d3a3127cf346173af933190db524611265d000a2b7c5b3bce21bc025082ce",
  );
});

test("size follows the version and an oversized text is refused, never truncated", () => {
  expect(encodeQr("A")).toHaveLength(21);
  expect(encodeQr("x".repeat(106))).toHaveLength(41);
  expect(() => encodeQr("x".repeat(107))).toThrow();
});
