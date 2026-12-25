import { expect, test } from "@playwright/test";
import { openSettings } from "../e2e/fixtures";
import { IMAGE, cloudView, newProfile, signIn, watchErrors } from "./helpers";

const background = () => getComputedStyle(document.documentElement).getPropertyValue("--bg-image");

test("the app background of an account library reaches the projector", async ({ browser }) => {
  const problems: string[] = [];
  const { context, page } = await newProfile(browser);
  watchErrors(page, problems);
  await signIn(page, "alice");
  await cloudView(page);
  await openSettings(page, "look");
  await page.getByTestId("background-input").setInputFiles(IMAGE);
  await expect.poll(() => page.evaluate(background)).toContain("blob:");
  await page.getByRole("button", { name: "Готово" }).click();

  const viewer = await context.newPage();
  watchErrors(viewer, problems);
  await viewer.goto("/viewer");
  await expect(viewer.getByTestId("viewer-root")).toBeVisible();
  await expect.poll(() => viewer.evaluate(background)).toContain("blob:");
  expect(problems).toEqual([]);
});
