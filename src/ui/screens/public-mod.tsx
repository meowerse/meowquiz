import { useState } from "react";
import { t, getLanguage } from "../../i18n";
import { publicApi, reasons, type ModCase } from "../../services/public-api";
import { Button, ConfirmDialog } from "../components";
import { Action, Load } from "./public-request";

const decisions = [
  "dismiss",
  "quarantine",
  "restore",
  "takedown",
  "reinstate",
  "hold",
  "release",
  "ban_publisher",
  "unban_publisher",
  "deny_content",
  "uphold",
] as const;

export function availableActions(
  {
    listing,
    appeal,
  }: { listing: Pick<ModCase["listing"], "state" | "hold">; appeal: string | null },
  admin: boolean,
) {
  const { state, hold } = listing;
  const actions: (typeof decisions)[number][] = ["deny_content"];
  if (["live", "review", "quarantined", "unpublished"].includes(state))
    actions.unshift("dismiss", "takedown");
  if (state === "live" || state === "review") actions.push("quarantine");
  if (state === "review" || state === "quarantined") actions.push("restore");
  if (state === "removed") {
    if (!hold) actions.push("reinstate");
    if (appeal !== null) actions.push("uphold");
    if (admin) actions.push(hold ? "release" : "hold");
  }
  if (admin) actions.push("ban_publisher", "unban_publisher");
  return actions;
}

export function Moderation({ admin }: { admin: boolean }) {
  const [pid, select] = useState("");
  return (
    <section className="pub-stack pub-console">
      <h2>{t("pub.mod")}</h2>
      {pid ? (
        <>
          <Button onClick={() => select("")}>{t("pub.queue")}</Button>
          <Load key={pid} read={() => publicApi.caseView(pid)}>
            {(data, refresh) => <Review data={data} admin={admin} refresh={refresh} />}
          </Load>
        </>
      ) : (
        <>
          <form
            className="pub-row"
            onSubmit={(e) => {
              e.preventDefault();
              select(String(new FormData(e.currentTarget).get("pid")));
            }}
          >
            <label>
              {t("pub.pid")}
              <input className="input" name="pid" required pattern="p_[0-9a-f]{32}" />
            </label>
            <Button type="submit">{t("pub.inspect")}</Button>
          </form>
          <Load read={publicApi.queue}>
            {({ items }, refresh) => (
              <>
                <Button onClick={refresh}>{t("pub.refresh")}</Button>
                {!items.length && <p>{t("pub.clear")}</p>}
                {items.map((item) => (
                  <article className="pub-stack" key={item.pid}>
                    <h3 dir="auto">{item.title}</h3>
                    <strong>
                      {t(`pub.${item.state}`)} ·{" "}
                      {t("pub.weight", { n: item.reportWeight, s: item.severity })}
                    </strong>
                    {item.appealed && <span>{t("pub.appealed")}</span>}
                    {item.reports.map((r) => (
                      <span key={r.category}>
                        {t(`pub.${r.category}`)} · {r.count}
                      </span>
                    ))}
                    <Button onClick={() => select(item.pid)}>{t("pub.inspect")}</Button>
                  </article>
                ))}
              </>
            )}
          </Load>
        </>
      )}
    </section>
  );
}
function Review({ data, admin, refresh }: { data: ModCase; admin: boolean; refresh: () => void }) {
  const { listing, versions, reports, appeal, log } = data;
  const [version, setVersion] = useState<number>();
  const actions = availableActions(data, admin);
  const [pending, confirm] = useState<{
    action: (typeof actions)[number];
    reason: (typeof reasons)[number];
    ref: string;
  }>();
  return (
    <article className="pub-stack">
      <h3 dir="auto">{listing.title}</h3>
      <span>
        {listing.pid} · {t(`pub.${listing.state}`)}
      </span>
      <p dir="auto">{listing.description}</p>
      {listing.credit && <bdi>{listing.credit}</bdi>}
      {appeal !== null && (
        <p>
          {t("pub.appeal")} · <bdi>{appeal}</bdi>
        </p>
      )}
      {reports.map((r) => (
        <p key={r.id}>
          {t(`pub.${r.category}`)} · {t(`pub.${r.status}`)} · <bdi>{r.detail}</bdi>
        </p>
      ))}
      <details>
        <summary>{t("pub.historyLog")}</summary>
        {log.map((row, index) => (
          <p key={index}>
            {new Date(row.at).toLocaleString(getLanguage())} · {actionsLabel(row.action)} ·{" "}
            {t(`pub.${row.reason}`)} · <bdi>{row.ref}</bdi>
          </p>
        ))}
      </details>
      <div className="pub-row">
        {versions.map((v) => (
          <Button key={v.ver} onClick={() => setVersion(v.ver)}>
            {t("pub.document", { n: v.ver })}
          </Button>
        ))}
      </div>
      {version !== undefined && (
        <>
          <Button onClick={() => setVersion(undefined)}>{t("ui.close")}</Button>
          <Load key={version} read={() => publicApi.doc(listing.pid, version)}>
            {({ doc }) => <pre>{JSON.stringify(doc, null, 2)}</pre>}
          </Load>
        </>
      )}
      <Action done="pub.saved">
        {(run) => (
          <>
            <form
              className="pub-stack"
              onSubmit={(e) => {
                e.preventDefault();
                const fields = new FormData(e.currentTarget);
                const action = actions.find((a) => a === fields.get("action"));
                const reason = reasons.find((r) => r === fields.get("reason"));
                if (action && reason)
                  confirm({ action, reason, ref: String(fields.get("ref") ?? "").trim() });
              }}
            >
              <label>
                {t("pub.action")}
                <select className="input" required name="action" defaultValue="">
                  <option value="" disabled>
                    {t("pub.choose")}
                  </option>
                  {actions.map((a) => (
                    <option value={a} key={a}>
                      {t(`pub.${a}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("pub.reason")}
                <select className="input" required name="reason" defaultValue="">
                  <option value="" disabled>
                    {t("pub.choose")}
                  </option>
                  {reasons.map((r) => (
                    <option value={r} key={r}>
                      {t(`pub.${r}`)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("pub.ref")}
                <input className="input" name="ref" maxLength={64} />
              </label>
              <Button type="submit">{t("pub.apply")}</Button>
            </form>
            {pending && (
              <ConfirmDialog
                open
                title={t(`pub.${pending.action}`)}
                message={listing.title + " · " + t(`pub.${pending.reason}`)}
                confirmLabel={t("pub.apply")}
                onCancel={() => confirm(undefined)}
                onConfirm={() => {
                  confirm(undefined);
                  run(async () => {
                    await publicApi.act(listing.pid, pending.action, pending.reason, pending.ref);
                    refresh();
                  });
                }}
              />
            )}
          </>
        )}
      </Action>
    </article>
  );
}
function actionsLabel(value: string) {
  if (value === "auto_review") return t("pub.auto_review");
  const label = decisions.find((a) => a === value);
  return label ? t(`pub.${label}`) : value;
}
