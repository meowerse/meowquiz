import { useState } from "react";
import { fmtDate, t } from "../../i18n";
import { claimPairing, type DeviceCreds } from "../../sync/connected/api";
import type { AuthSession } from "../../sync/connected/session";
import { errorText } from "../../sync/connected/stored";
import type { RemoteSession, RemoteSnapshot } from "../../sync/connected/remote-session";
import { Button, Field, Notice } from "../components";
import { QrCode } from "../qr-code";

export type RoomAsk = "end" | "revokeAll" | "finish" | "forget" | { revoke: string; name: string };

function Group({
  title,
  children,
  testid,
}: {
  title: string;
  children: React.ReactNode;
  testid?: string;
}) {
  return (
    <section className="rp-group" data-testid={testid}>
      <h3 className="rp-title">{title}</h3>
      {children}
    </section>
  );
}

function Presence({ live }: { live: boolean }) {
  return (
    <span className={`rp-presence ${live ? "is-live" : ""}`.trim()}>
      <span className="rp-dot" aria-hidden="true" />
      {live ? t("connect.display.live") : t("connect.display.idle")}
    </span>
  );
}

/** A code field with its own submit: used for "the screen shows a code". */
function CodeForm({
  label,
  action,
  testid,
  length,
  disabled,
  onSubmit,
}: {
  label: string;
  action: string;
  testid: string;
  length: number;
  disabled: boolean;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  return (
    <form
      className="rp-code-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (code.trim()) onSubmit(code.trim().toUpperCase());
      }}
    >
      <Field label={label}>
        <input
          className="input"
          data-testid={`${testid}-input`}
          value={code}
          maxLength={length}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setCode(event.target.value)}
        />
      </Field>
      <Button
        variant="secondary"
        type="submit"
        data-testid={`${testid}-go`}
        disabled={disabled || !code.trim()}
      >
        {action}
      </Button>
    </form>
  );
}

/**
 * Everything about the room that is not the game itself, grouped: game extras, screens, operators,
 * the room. Mounted in exactly ONE place (the desktop rail or the phone's sheet), never both.
 */
export function RoomPanel({
  snap,
  session,
  stored,
  auth,
  onSignIn,
  onAsk,
  canUndo,
  isOwner,
  isOperator,
  onTeams,
  expiresFallback,
}: {
  snap: RemoteSnapshot;
  session: RemoteSession;
  stored: DeviceCreds;
  auth: AuthSession | null;
  onSignIn: () => void;
  onAsk: (ask: RoomAsk) => void;
  canUndo: boolean;
  isOwner: boolean;
  isOperator: boolean;
  onTeams: () => void;
  expiresFallback: number;
}) {
  const [pairError, setPairError] = useState("");
  const [pairDone, setPairDone] = useState(false);
  const priv = snap.priv;
  const live = snap.link === "live";
  const off = snap.pending || !live;
  const viewerCode = priv?.codes.find((c) => c.kind === "viewer" && c.expiresAt > snap.serverNow);
  const inviteCode = priv?.codes.find(
    (c) => c.kind === "privileged" && c.expiresAt > snap.serverNow,
  );
  const displays = priv?.devices.filter((d) => d.role === "viewer") ?? [];
  const controllers = priv?.devices.filter((d) => d.role !== "viewer") ?? [];
  const link = viewerCode ? `${location.origin}/viewer#join=${viewerCode.code}` : "";
  const finished = snap.view?.stage === "results";
  // A device added with the same account runs the game only (the server refuses the rest).
  const limited = snap.self?.role === "operator";

  return (
    <div className="room-panel" data-testid="room-panel">
      <Group title={t("rm.game")}>
        <div className="rp-actions">
          <Button
            variant="secondary"
            icon="undo"
            data-testid="remote-undo"
            disabled={off || !canUndo || !isOperator}
            onClick={() => session.command({ type: "undo" })}
          >
            {t("connect.r.undo")}
          </Button>
          <Button
            variant="secondary"
            icon="users"
            data-testid="remote-teams"
            disabled={off || !isOperator}
            onClick={onTeams}
          >
            {t("board.teams")}
          </Button>
          {limited ? null : (
            <Button
              variant="secondary"
              icon="trophy"
              data-testid="remote-finish"
              disabled={off || !isOperator || finished}
              onClick={() => onAsk("finish")}
            >
              {t("connect.r.finish")}
            </Button>
          )}
        </div>
      </Group>

      <Group title={t("connect.displays")} testid="rp-displays">
        {displays.length === 0 ? <p className="hint">{t("connect.displays.none")}</p> : null}
        <ul className="rp-list" data-testid="connect-displays">
          {displays.map((d, i) => {
            const name = d.label || t("connect.display.default", { n: i + 1 });
            return (
              <li key={d.deviceId} data-testid="connect-display">
                <span className="rp-name">{name}</span>
                <Presence live={d.connected} />
                {limited ? null : (
                  <Button
                    variant="ghost"
                    data-testid="connect-display-revoke"
                    aria-label={t("rm.disconnectNamed", { name })}
                    disabled={off}
                    onClick={() => onAsk({ revoke: d.deviceId, name })}
                  >
                    {t("connect.display.revoke")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {viewerCode ? (
          <div className="rp-code" data-testid="connect-viewer-code">
            <p className="hint">{t("rm.code.hint", { url: `${location.host}/viewer` })}</p>
            <p
              className="display-code"
              aria-label={t("connect.code.label")}
              data-testid="connect-code"
            >
              {viewerCode.code}
            </p>
            <QrCode text={link} label={t("connect.code.qr")} />
          </div>
        ) : null}
        {limited ? <p className="hint">{t("rm.limited")}</p> : null}
        {limited ? null : (
          <div className="rp-actions">
            <Button
              variant="secondary"
              icon="plus"
              data-testid="connect-mint-viewer"
              disabled={off}
              onClick={() => session.admin({ type: "mint", kind: "viewer" })}
            >
              {t("connect.code.show")}
            </Button>
            {displays.length > 0 ? (
              <Button
                variant="danger"
                data-testid="connect-revoke-all"
                disabled={off}
                onClick={() => onAsk("revokeAll")}
              >
                {t("connect.display.revokeAll")}
              </Button>
            ) : null}
          </div>
        )}
        {limited ? null : (
          <CodeForm
            label={t("connect.pair.input")}
            action={t("connect.pair.go")}
            testid="connect-pair"
            length={6}
            disabled={!auth}
            onSubmit={(code) => {
              setPairError("");
              setPairDone(false);
              if (!auth) return onSignIn();
              claimPairing(auth, code, stored).then(
                () => setPairDone(true),
                (failure) => setPairError(errorText(failure)),
              );
            }}
          />
        )}
        {pairDone ? <Notice inline tone="success" message={t("connect.pair.done")} /> : null}
        {pairError ? <Notice inline tone="danger" message={pairError} /> : null}
        {!auth ? (
          <Button variant="ghost" data-testid="connect-pair-signin" onClick={onSignIn}>
            {t("rm.signInForPairing")}
          </Button>
        ) : null}
      </Group>

      <Group title={t("rm.operators")} testid="rp-operators">
        <p data-testid="connect-operator">
          {isOperator
            ? t("connect.control.operator")
            : snap.operatorId
              ? t("connect.control.other")
              : t("connect.control.none")}
        </p>
        <ul className="rp-list">
          {controllers.map((d) => (
            <li key={d.deviceId}>
              <span className="rp-name">
                {d.label ||
                  (d.role === "owner" ? t("connect.device.owner") : t("connect.device.coHost"))}
                {d.deviceId === snap.self?.deviceId ? ` (${t("connect.device.this")})` : ""}
              </span>
              <Presence live={d.connected} />
            </li>
          ))}
        </ul>
        <div className="rp-actions">
          {isOperator && !limited ? (
            <Button
              variant="secondary"
              data-testid="connect-release"
              disabled={off}
              onClick={() => session.release()}
            >
              {t("connect.control.release")}
            </Button>
          ) : null}
          {isOwner ? (
            <Button
              variant="secondary"
              icon="users"
              data-testid="connect-mint-privileged"
              disabled={off}
              onClick={() => session.admin({ type: "mint", kind: "privileged" })}
            >
              {t("connect.control.invite")}
            </Button>
          ) : null}
        </div>
        {inviteCode ? (
          <div data-testid="connect-invite">
            <p className="display-code">{inviteCode.code}</p>
            <p className="hint">{t("connect.control.inviteHint")}</p>
          </div>
        ) : null}
        <p className="hint">{t("rm.sameAccountHint")}</p>
      </Group>

      <Group title={t("connect.session")}>
        <p className="hint" data-testid="connect-expiry">
          {t("connect.expiry", {
            hours: 12,
            when: fmtDate(priv?.roomExpiresAt ?? expiresFallback, {
              dateStyle: "short",
              timeStyle: "short",
            }),
          })}
        </p>
        <div className="rp-actions">
          {isOwner ? (
            <Button variant="danger" data-testid="connect-end" onClick={() => onAsk("end")}>
              {t("connect.session.end")}
            </Button>
          ) : null}
          <Button variant="ghost" data-testid="connect-forget" onClick={() => onAsk("forget")}>
            {t("connect.forget")}
          </Button>
        </div>
      </Group>
    </div>
  );
}
