// Tracks a service worker update that is installed and waiting. Applying it is always
// user-triggered (menu button): the worker only skips waiting on this message.
export type UpdateState = "none" | "waiting" | "busy";

let state: UpdateState = "none";
let waiting: ServiceWorker | null = null;
let reloading = false;
const listeners = new Set<() => void>();

function set(next: UpdateState): void {
  if (state === next) return;
  state = next;
  for (const listener of listeners) listener();
}

export const subscribeUpdate = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const updateState = (): UpdateState => state;

function track(worker: ServiceWorker): void {
  // Without a controller this is the first install, not an update.
  if (worker.state === "installed" && navigator.serviceWorker.controller) {
    waiting = worker;
    set("waiting");
    // Applied or replaced from another tab: the button would do nothing.
    worker.addEventListener("statechange", () => {
      if (worker.state === "redundant" || worker.state === "activated") set("none");
    });
  }
}

export function watchUpdates(registration: ServiceWorkerRegistration): void {
  if (registration.waiting) track(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => track(worker));
  });
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === "UPDATE_BUSY") set("busy");
  });
}

export function applyUpdate(): void {
  if (!waiting) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- ServiceWorker.postMessage has no targetOrigin
  waiting.postMessage({ type: "SKIP_WAITING" });
}
