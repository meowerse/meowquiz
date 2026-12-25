import { readFileSync } from "node:fs";
import { expect, test } from "../e2e/fixtures";
import { MANUAL_SETTINGS } from "../e2e/manual-settings";
import { openConnect, seedQuiz, signedInAs } from "./helpers";

const QUIZ_ID = "q00000000000000000000000000000007";
const CLIP = `${"a".repeat(24)}.webm`;
const QUIZ = {
  schema: 3,
  requires: ["appearance-media"],
  appearance: { backgroundColor: "#402020", background: `[[video:${CLIP}]]` },
  title: "Video look",
  version: "1",
  themes: [
    {
      name: "One",
      questions: [{ type: "choice", text: "Pick A", options: ["A", "B"], correct: 0 }],
    },
  ],
};
const BYTES = [...readFileSync("fixtures/tiny.webm")];

// Both create paths send a copy of the quiz without its background media.
for (const mode of ["room", "arena"] as const) {
  test(`${mode} can be created from a quiz with a video background`, async ({ page, context }) => {
    await signedInAs(context, `look-${mode}`);
    // This test server has no account session endpoint.
    await page.route("**/api/auth/session", (route) => route.fulfill({ json: {} }));
    await page.goto("/");
    await expect(page.getByTestId("start-game")).toBeEnabled();
    await seedQuiz(
      page,
      QUIZ,
      JSON.stringify({ ...JSON.parse(MANUAL_SETTINGS), lastQuizId: QUIZ_ID }),
      QUIZ_ID,
    );
    await page.evaluate(
      async ([path, bytes]) => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const open = indexedDB.open("meowquiz");
          open.addEventListener("success", () => resolve(open.result));
        });
        const put = db.transaction("files", "readwrite").objectStore("files");
        put.put({ kind: "bytes", bytes: new Uint8Array(bytes).buffer }, path);
      },
      [`media/${QUIZ_ID}/${CLIP}`, BYTES] as const,
    );
    await page.reload();

    const bodies: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("/api/rooms"))
        bodies.push(request.postData() ?? "");
    });
    if (mode === "room") {
      await openConnect(page);
      await page.getByTestId("connect-signin").click();
      await page.getByTestId("connect-upload").click();
      await page.waitForURL("**/remote");
    } else {
      await page.getByTestId("arena-host").click();
      await page.getByTestId("arena-sign-in").click();
      await page.getByTestId("arena-create").click();
      await expect(page.getByTestId("arena-code")).toBeVisible();
    }
    const sent = bodies.filter((body) => body.includes("Video look"));
    expect(sent.length).toBeGreaterThan(0);
    for (const body of sent) expect(body).not.toContain("[[video:");
  });
}
