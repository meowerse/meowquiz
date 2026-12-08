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
}

export async function watchSockets(page: Page): Promise<Net> {
  const frames: string[] = [];
  const open: { close: (o: { code: number }) => void }[] = [];
  let blocked = false;
  let count = 0;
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
      if (typeof message === "string") frames.push(message);
      ws.send(message);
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
  };
}

/** Pre-sets the synthetic identity (test build only) before any page script runs. */
export async function signedInAs(context: BrowserContext, sub: string): Promise<void> {
  await context.addInitScript((value) => {
    localStorage.setItem("mq:synthetic-sub", value);
  }, sub);
}

export async function openConnect(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByTestId("start-game")).toBeEnabled();
  await page.getByTestId("connect-open").click();
  await expect(page.getByTestId("connect-screen")).toBeVisible();
}

/** Signs in, uploads the selected demo quiz and waits for a live connection. */
export async function createRoom(page: Page): Promise<void> {
  await openConnect(page);
  await page.getByTestId("connect-signin").click();
  await page.getByTestId("connect-upload").click();
  await expect(page.getByTestId("connect-link")).toHaveAttribute("data-state", "live");
}

/** Mints a viewer code on the phone and returns it. */
export async function mintViewerCode(page: Page): Promise<string> {
  await page.getByTestId("connect-mint-viewer").click();
  const code = page.getByTestId("connect-code");
  await expect(code).toHaveText(/^[2-9A-HJ-NP-Z]{8}$/);
  return (await code.textContent()) ?? "";
}

export async function joinDisplay(page: Page, code: string): Promise<void> {
  await page.goto(`/viewer#join=${code}`);
  await expect(page.getByTestId("display-confirm")).toBeVisible();
  await page.getByTestId("display-confirm-join").click();
  // The first snapshot has arrived (the waiting screen has no stage).
  await expect(page.getByTestId("viewer-root")).toHaveAttribute("data-stage", /.+/);
}
