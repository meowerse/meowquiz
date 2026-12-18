import type { BrowserContext, Page } from "@playwright/test";
import { expect } from "../e2e/fixtures";

/** Everything the page's room sockets carried, plus switches to simulate an outage. */
export interface Net {
  /** Raw text of every server -> page frame. */
  frames: string[];
  /** How many room sockets the page has tried to open. */
  opened: () => number;
  /** While true new room sockets are refused (the server is "unreachable"). */
  block: (on: boolean) => void;
  /** Drops every currently open room socket. */
  drop: () => void;
  /** Rewrites each server -> page frame string; pass null to stop rewriting. */
  rewrite: (fn: ((frame: string) => string) | null) => void;
}

export async function watchSockets(page: Page): Promise<Net> {
  const frames: string[] = [];
  const open: { close: (o: { code: number }) => void }[] = [];
  let blocked = false;
  let count = 0;
  let rewrite: ((frame: string) => string) | null = null;
  await page.routeWebSocket(/\/api\/rooms\/.+\/ws/, (ws) => {
    count += 1;
    if (blocked) {
      void ws.close({ code: 1001 });
      return;
    }
    const server = ws.connectToServer();
    open.push(ws);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message === "string") {
        frames.push(message);
        ws.send(rewrite ? rewrite(message) : message);
      } else ws.send(message);
    });
    ws.onClose(() => server.close());
    server.onClose((code) => void ws.close({ code: code ?? 1000 }));
  });
  return {
    frames,
    opened: () => count,
    block: (on) => {
      blocked = on;
    },
    drop: () => {
      for (const ws of open.splice(0)) void ws.close({ code: 1001 });
    },
    rewrite: (fn) => {
      rewrite = fn;
    },
  };
}

/** Seeds the committed quiz and settings without racing the app's first schema upgrade. */
export async function seedQuiz(
  page: Page,
  quizData: unknown,
  settingsText: string,
  quizId: string,
): Promise<void> {
  await page.evaluate(
    async (data) => {
      const { quiz, settings, id } = data;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("meowquiz", 1);
        request.addEventListener("upgradeneeded", () => {
          if (!request.result.objectStoreNames.contains("files")) {
            request.result.createObjectStore("files");
          }
        });
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("files", "readwrite");
          const store = tx.objectStore("files");
          store.put({ kind: "text", text: JSON.stringify(quiz) }, `quizzes/${id}.json`);
          store.put({ kind: "text", text: settings }, "settings.json");
          tx.addEventListener("complete", () => resolve());
          tx.addEventListener("error", () => reject(tx.error));
        });
      } finally {
        db.close();
      }
    },
    { quiz: quizData, settings: settingsText, id: quizId },
  );
}

/** Pre-sets the synthetic identity (test build only) before any page script runs. */
export async function signedInAs(context: BrowserContext, sub: string): Promise<void> {
  await context.addInitScript((value) => {
    localStorage.setItem("mq:synthetic-sub", value);
  }, sub);
}

/** The in-game / menu entry for every screen and phone (the old projector button). */
export async function openDevices(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Устройства" }).click();
  await expect(page.getByTestId("devices-sheet")).toBeVisible();
}

/** The menu with the Devices sheet open and the online panel ready. */
export async function openConnect(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await openDevices(page);
  await expect(page.getByTestId("online-panel")).toBeVisible();
}

/** Signs in, starts a fresh online game with the selected demo quiz and lands on /remote, live. */
export async function createRoom(page: Page): Promise<void> {
  await openConnect(page);
  await page.getByTestId("connect-signin").click();
  await expect(page.getByTestId("connect-upload-body")).toBeVisible();
  await expect(page.getByTestId("connect-upload-body")).not.toContainText(/картинки|images/i);
  await page.getByTestId("connect-upload").click();
  await page.waitForURL("**/remote");
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
}

/** The room controls live in the desktop rail or, on a phone, in the Room sheet: open whichever applies. */
export async function openRoomPanel(page: Page): Promise<void> {
  if (await page.getByTestId("room-panel").isVisible()) return;
  await page.getByTestId("remote-room-open").click();
  await expect(page.getByTestId("room-panel")).toBeVisible();
}

/** Closes the phone's sheet (a no-op on a desktop, where the panel is a rail). */
export async function closeRoomPanel(page: Page): Promise<void> {
  if (await page.getByTestId("room-sheet").isVisible()) {
    await page.getByTestId("sheet-close").click();
    await expect(page.getByTestId("room-sheet")).toBeHidden();
  }
}

/** Runs `work` with the room controls open, then puts the page back as it was. */
export async function inRoomPanel<T>(page: Page, work: () => Promise<T>): Promise<T> {
  await openRoomPanel(page);
  try {
    return await work();
  } finally {
    await closeRoomPanel(page);
  }
}

/** Mints a viewer code on the phone and returns it. */
export async function mintViewerCode(page: Page): Promise<string> {
  return inRoomPanel(page, async () => {
    await page.getByTestId("connect-mint-viewer").click();
    const code = page.getByTestId("connect-code");
    await expect(code).toHaveText(/^[2-9A-HJ-NP-Z]{8}$/);
    return (await code.textContent()) ?? "";
  });
}

export async function joinDisplay(page: Page, code: string): Promise<void> {
  await page.goto(`/viewer#join=${code}`);
  await expect(page.getByTestId("display-confirm")).toBeVisible();
  await page.getByTestId("display-confirm-join").click();
  // The first snapshot has arrived (the waiting screen has no stage).
  await expect(page.getByTestId("viewer-root")).toHaveAttribute("data-stage", /.+/);
}

/** Parses WebSocket frames and returns paths where the answer text appears in string values. */
export function leakedAnswer(frames: string[], answer: string): string[] {
  const hits: string[] = [];
  const walk = (value: unknown, trail: string): void => {
    if (typeof value === "string") {
      if (value.includes(answer)) hits.push(`${trail}=${value.slice(0, 80)}`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${trail}[${index}]`));
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) walk(item, trail ? `${trail}.${key}` : key);
    }
  };
  for (const raw of frames.flatMap((frame) => frame.split("\n"))) {
    if (!raw) continue;
    try {
      walk(JSON.parse(raw), "");
    } catch {
      if (raw.includes(answer)) hits.push(`raw=${raw.slice(0, 80)}`);
    }
  }
  return hits;
}
