import { expect, test } from "bun:test";
import { updateState, watchUpdates } from "./sw-update";

class Worker extends EventTarget {
  state: string;
  constructor(state: string) {
    super();
    this.state = state;
  }
  set(next: string): void {
    this.state = next;
    this.dispatchEvent(new Event("statechange"));
  }
  postMessage(): void {}
}
class Registration extends EventTarget {
  installing: Worker | null = null;
  waiting: Worker | null = null;
  active: Worker | null = null;
}
class Container extends EventTarget {
  controller: object | null = null;
}
const asReg = (r: Registration) => r as unknown as ServiceWorkerRegistration;
const asCont = (c: Container) => c as unknown as ServiceWorkerContainer;

test("first install: installing, then ready; a failed first install is failed", () => {
  const reg = new Registration();
  const container = new Container();
  const worker = new Worker("installing");
  reg.installing = worker;
  watchUpdates(asReg(reg), asCont(container));
  expect(updateState()).toBe("installing");
  reg.installing = null;
  reg.active = worker;
  worker.set("activated");
  expect(updateState()).toBe("ready");

  const bad = new Registration();
  const badWorker = new Worker("installing");
  bad.installing = badWorker;
  watchUpdates(asReg(bad), asCont(new Container()));
  bad.installing = null;
  badWorker.set("redundant");
  expect(updateState()).toBe("failed");
});

test("update lifecycle: updating, waiting, replaced by a newer one, applied elsewhere", () => {
  const reg = new Registration();
  const container = new Container();
  container.controller = {};
  reg.active = new Worker("activated");
  watchUpdates(asReg(reg), asCont(container));
  expect(updateState()).toBe("ready");

  const next = new Worker("installing");
  reg.installing = next;
  reg.dispatchEvent(new Event("updatefound"));
  expect(updateState()).toBe("updating");
  // A bad install ends redundant: the running version stays offline-ready.
  reg.installing = null;
  next.set("redundant");
  expect(updateState()).toBe("ready");

  const b = new Worker("installing");
  reg.installing = b;
  reg.dispatchEvent(new Event("updatefound"));
  reg.installing = null;
  reg.waiting = b;
  b.set("installed");
  expect(updateState()).toBe("waiting");

  // Another tab applied it: the waiting worker activates and becomes the active one.
  reg.waiting = null;
  reg.active = b;
  b.set("activated");
  expect(updateState()).toBe("ready");
});

test("a refused apply shows busy until the waiting worker is gone", () => {
  const reg = new Registration();
  const container = new Container();
  container.controller = {};
  reg.active = new Worker("activated");
  reg.waiting = new Worker("installed");
  watchUpdates(asReg(reg), asCont(container));
  expect(updateState()).toBe("waiting");
  container.dispatchEvent(Object.assign(new Event("message"), { data: { type: "UPDATE_BUSY" } }));
  expect(updateState()).toBe("busy");
  reg.waiting.set("redundant");
  reg.waiting = null;
  (reg.active as Worker).set("activated");
  expect(updateState()).toBe("ready");
});
