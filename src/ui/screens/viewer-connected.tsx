import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { setLanguagePref, t } from "../../i18n";
import { useLanguage } from "../../i18n/react";
import {
  ApiError,
  createPairing,
  joinWithCode,
  pollPairing,
  type DisplayJoin,
} from "../../sync/connected/api";
import { wsUrl } from "../../sync/connected/config";
import { useVerdictExpiry } from "../../sync/connected/use-verdict-expiry";
import { ViewerSession } from "../../sync/connected/viewer-session";
import { Button, Card } from "../components";
import { createMediaSource } from "../../sync/connected/media";
import { MediaSourceContext } from "../services-context";
import { ViewerStage } from "./viewer";

const STORE_KEY = "meowquiz:display";
const POLL_MS = 3000;

interface Creds {
  roomId: string;
  token: string;
}

function readAttached(): Creds | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return null;
    const { roomId, token } = raw as Record<string, unknown>;
    return typeof roomId === "string" && typeof token === "string" ? { roomId, token } : null;
  } catch {
    return null;
  }
}

function writeAttached(value: Creds | null): void {
  try {
    if (value) localStorage.setItem(STORE_KEY, JSON.stringify(value));
    else localStorage.removeItem(STORE_KEY);
  } catch {
    // storage blocked: this display just will not auto-resume after a reload
  }
}

const b64 = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return t("display.err.network");
    if (error.status === 429) return t("connect.err.rate");
    if (error.code === "ROOM_FULL") return t("connect.err.full");
    return t("connect.err.code");
  }
  return t("connect.err.generic");
}

/** Each connected device picks its own language; it never follows server data. */
function LanguageToggle() {
  const language = useLanguage();
  return (
    <div className="display-language" role="group" aria-label={t("display.language")}>
      {(["ru", "en"] as const).map((code) => (
        <button
          key={code}
          type="button"
          className="button button-ghost"
          aria-pressed={language === code}
          data-testid={`display-lang-${code}`}
          onClick={() => setLanguagePref(code)}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

type Step =
  | { k: "entry"; error?: string; busy?: boolean }
  | { k: "show"; code: string; secret: string; token: string; expiresAt: number }
  | { k: "confirm"; join: Omit<DisplayJoin, "token">; token: string };

/**
 * The account-free display. Attaching always goes through an explicit confirm step that names
 * the game and the host, so a stranger who claims the code on screen cannot attach this display
 * to their room without anyone noticing.
 */
export function ConnectedViewer({ initialCode }: { initialCode: string | null }) {
  useLanguage();
  const [attached, setAttached] = useState<Creds | null>(readAttached);
  const [step, setStep] = useState<Step>({ k: "entry" });
  const [code, setCode] = useState(initialCode ?? "");
  const autoJoined = useRef(false);

  const redeem = async (value: string): Promise<void> => {
    setStep({ k: "entry", busy: true });
    try {
      const { token, ...join } = await joinWithCode(value.trim().toUpperCase());
      setStep({ k: "confirm", join, token });
    } catch (error) {
      setStep({ k: "entry", error: errorText(error) });
    }
  };

  useEffect(() => {
    if (!initialCode || autoJoined.current || attached) return;
    autoJoined.current = true;
    void redeem(initialCode);
  }, []);

  // Flow A: this display makes its own token and sends only its hash.
  const show = async (): Promise<void> => {
    setStep({ k: "entry", busy: true });
    try {
      const token = b64(crypto.getRandomValues(new Uint8Array(32)));
      const pairing = await createPairing(await sha256Hex(token));
      setStep({ k: "show", token, ...pairing });
    } catch (error) {
      setStep({ k: "entry", error: errorText(error) });
    }
  };

  const showing = step.k === "show" ? step : null;
  useEffect(() => {
    if (!showing) return undefined;
    const state = { live: true };
    const loop = async (): Promise<void> => {
      while (state.live) {
        if (Date.now() >= showing.expiresAt) {
          setStep({ k: "entry", error: t("display.expired") });
          return;
        }
        try {
          const payload = await pollPairing(showing.code, showing.secret);
          if (payload && state.live) {
            setStep({ k: "confirm", join: payload, token: showing.token });
            return;
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            if (state.live) setStep({ k: "entry", error: t("display.expired") });
            return;
          }
        }
        await new Promise((resolve) => globalThis.setTimeout(resolve, POLL_MS));
      }
    };
    void loop();
    return () => {
      state.live = false;
    };
  }, [showing?.code]);

  if (attached) {
    return (
      <Attached
        creds={attached}
        onForget={() => {
          writeAttached(null);
          setAttached(null);
          setStep({ k: "entry" });
        }}
      />
    );
  }

  if (step.k === "confirm") {
    const host = step.join.hostLabel || t("display.hostDefault");
    return (
      <main className="viewer viewer-idle display-pane" data-testid="display-confirm">
        <LanguageToggle />
        <Card className="display-card">
          <h1 className="viewer-display">{t("display.confirmTitle")}</h1>
          <p className="display-fact" data-testid="display-confirm-game">
            {t("display.confirmGame", { title: step.join.title })}
          </p>
          <p className="display-fact" data-testid="display-confirm-host">
            {t("display.confirmHost", { host })}
          </p>
          <div className="display-actions">
            <Button variant="ghost" onClick={() => setStep({ k: "entry" })}>
              {t("ui.cancel")}
            </Button>
            <Button
              variant="primary"
              data-testid="display-confirm-join"
              onClick={() => {
                const next = { roomId: step.join.roomId, token: step.token };
                writeAttached(next);
                setAttached(next);
              }}
            >
              {t("display.confirmJoin")}
            </Button>
          </div>
        </Card>
      </main>
    );
  }

  return (
    <main className="viewer viewer-idle display-pane" data-testid="display-entry">
      <LanguageToggle />
      <Card className="display-card">
        <h1 className="viewer-display">{t("display.title")}</h1>
        {step.k === "show" ? (
          <div data-testid="display-pairing">
            <p className="hint">{t("display.codeHere")}</p>
            <p className="display-code" data-testid="display-code">
              {step.code}
            </p>
            <p className="hint">{t("display.waitingHost")}</p>
          </div>
        ) : (
          <>
            <form
              className="display-form"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                if (code.trim()) void redeem(code);
              }}
            >
              <label className="field">
                <span className="field-label">{t("display.enterCode")}</span>
                <input
                  className="input display-input"
                  data-testid="display-code-input"
                  value={code}
                  autoCapitalize="characters"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={8}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <Button
                variant="primary"
                type="submit"
                data-testid="display-join"
                disabled={step.busy === true}
              >
                {t("display.join")}
              </Button>
            </form>
            <p className="hint">{t("display.orShow")}</p>
            <Button
              data-testid="display-show-code"
              onClick={() => void show()}
              disabled={step.busy === true}
            >
              {t("display.showCode")}
            </Button>
            {step.error ? (
              <p className="field-error" role="alert" data-testid="display-error">
                {step.error}
              </p>
            ) : null}
          </>
        )}
      </Card>
    </main>
  );
}

/** The live display: last good frame, an honest stale banner, auto-reconnect, wake lock. */
function Attached({ creds, onForget }: { creds: Creds; onForget: () => void }) {
  const [session] = useState(
    () =>
      new ViewerSession({ roomId: creds.roomId, token: creds.token }, { url: wsUrl(creds.roomId) }),
  );
  const snap = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.get(),
  );

  useEffect(() => {
    session.start();
    const nudge = (): void => session.nudge();
    globalThis.addEventListener("online", nudge);
    document.addEventListener("visibilitychange", nudge);
    let lock: WakeLockSentinel | null = null;
    const hold = (): void => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock?.request("screen").then(
        (sentinel) => {
          lock = sentinel;
        },
        () => undefined, // best effort: not every TV browser has it
      );
    };
    hold();
    document.addEventListener("visibilitychange", hold);
    return () => {
      globalThis.removeEventListener("online", nudge);
      document.removeEventListener("visibilitychange", nudge);
      document.removeEventListener("visibilitychange", hold);
      void lock?.release();
      session.stop();
    };
  }, [session]);

  const view = useVerdictExpiry(snap.view);
  // Images come with this device's token and are shown as blob: URLs; the Room decides which ones.
  const media = useMemo(
    () => createMediaSource(creds.roomId, creds.token),
    [creds.roomId, creds.token],
  );

  if (snap.link === "ended") {
    return (
      <main className="viewer viewer-idle display-pane" data-testid="display-ended">
        <LanguageToggle />
        <Card className="display-card">
          <h1 className="viewer-display">
            {snap.ended === "revoked" ? t("display.ended.revoked") : t("display.ended.closed")}
          </h1>
          <Button variant="primary" data-testid="display-again" onClick={onForget}>
            {t("display.again")}
          </Button>
        </Card>
      </main>
    );
  }
  return (
    <MediaSourceContext.Provider value={media}>
      <ViewerStage view={view} stale={snap.link !== "live" && snap.view !== null} />
      {/* Never reached the room (dead or wrong room after a reload): offer a way out. */}
      {snap.view === null && snap.link === "stale" ? (
        <button
          type="button"
          className="button button-ghost display-escape"
          data-testid="display-again"
          onClick={onForget}
        >
          {t("display.again")}
        </button>
      ) : null}
    </MediaSourceContext.Provider>
  );
}
