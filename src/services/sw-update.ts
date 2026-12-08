// Offline readiness of the web build, derived from the service worker lifecycle.
// Applying an update is always user-triggered (menu button): the worker only skips waiting
// on this message. "none" means no worker (Tauri, dev, unsupported browser, not yet registered).
export type UpdateState =
  | "none" // no worker information (yet)
  | "installing" // first visit: still precaching, not offline-ready
  | "ready" // every file is cached: the app works offline
  | "updating" // a new version is downloading; the running one keeps working offline
  | "waiting" // a new version is installed and waits for the menu's «Обновить»
  | "busy" // the update was refused because another window is open
  | "failed"; // the first install failed: no offline mode

let state: UpdateState = "none";
let busy = false;
let reloading = false;
let current: { registration: ServiceWorkerRegistration; container: ServiceWorkerContainer } | null =
  null;
const listeners = new Set<() => void>();
const seen = new WeakSet<ServiceWorker>();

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

/** The state is a pure function of the registration, so lifecycle events can arrive in any order. */
function recompute(): void {
  if (!current) return;
  const { registration, container } = current;
  const { waiting, installing, active } = registration;
  // Without a controller a waiting worker is the first install, not an update.
  if (waiting && container.controller) set(busy ? "busy" : "waiting");
  else {
    busy = false;
    if (installing || (waiting && !container.controller)) {
      set(active?.state === "activated" || container.controller ? "updating" : "installing");
    } else set(active?.state === "activated" ? "ready" : active ? "installing" : "failed");
  }
}

function follow(worker: ServiceWorker | null): void {
  if (!worker || seen.has(worker)) return;
  seen.add(worker);
  worker.addEventListener("statechange", recompute);
}

export function watchUpdates(
  registration: ServiceWorkerRegistration,
  container: ServiceWorkerContainer = navigator.serviceWorker,
): void {
  current = { registration, container };
  const followAll = (): void => {
    follow(registration.installing);
    follow(registration.waiting);
    follow(registration.active);
    recompute();
  };
  followAll();
  registration.addEventListener("updatefound", followAll);
  container.addEventListener("controllerchange", recompute);
  container.addEventListener("message", (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type !== "UPDATE_BUSY") return;
    busy = true;
    recompute();
  });
}

export function applyUpdate(): void {
  const waiting = current?.registration.waiting;
  if (!waiting || !current) return;
  busy = false;
  recompute();
  current.container.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- ServiceWorker.postMessage has no targetOrigin
  waiting.postMessage({ type: "SKIP_WAITING" });
}
