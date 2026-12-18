import { expect, test } from "../e2e/fixtures";
import { MANUAL_SETTINGS } from "../e2e/manual-settings";
import { createRoom, seedQuiz, signedInAs } from "./helpers";

const QUIZ_ID = "q00000000000000000000000000000004";
const QUIZ = {
  schema: 3,
  title: "Room Multi",
  version: "1",
  themes: [
    {
      name: "Colours",
      questions: [
        {
          type: "multi",
          text: "Pick Red and Blue",
          options: ["Red", "Green", "Blue"],
          correct: [0, 2],
          notes: "SECRET_NOTE",
        },
      ],
    },
  ],
};

test("connected room: multi toggles travel by command and reveal marks every correct option", async ({
  browser,
}) => {
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await signedInAs(phoneCtx, `multi-room-${crypto.randomUUID()}`);
  const phone = await phoneCtx.newPage();
  try {
    await phone.goto("/");
    await seedQuiz(
      phone,
      QUIZ,
      JSON.stringify({ ...JSON.parse(MANUAL_SETTINGS), lastQuizId: QUIZ_ID }),
      QUIZ_ID,
    );
    await createRoom(phone);

    await phone.getByTestId("remote-tile-0-0").click();
    await expect(phone.getByTestId("remote-option-0")).toBeVisible();
    await expect(phone.getByTestId("remote-option-correct")).toHaveCount(0);

    await phone.getByTestId("remote-option-0").click();
    await phone.getByTestId("remote-option-2").click();
    await expect(phone.getByTestId("remote-option-0")).toHaveAttribute("aria-pressed", "true");
    await expect(phone.getByTestId("remote-option-2")).toHaveAttribute("aria-pressed", "true");
    await expect(phone.getByTestId("remote-option-correct")).toHaveCount(0);
    await expect(phone.getByTestId("remote-lock")).toHaveCount(0);

    await phone.getByTestId("remote-reveal").click();
    await expect(phone.getByTestId("remote-option-0")).toHaveClass(/is-correct/);
    await expect(phone.getByTestId("remote-option-2")).toHaveClass(/is-correct/);
    await expect(phone.getByTestId("remote-result")).toContainText("верный набор");
    await expect(phone.getByTestId("remote-option-1")).toBeDisabled();

    await phone.getByTestId("remote-correct").click();
    await expect(phone.getByTestId("remote-verdict")).toBeVisible();
  } finally {
    await phoneCtx.close();
  }
});
