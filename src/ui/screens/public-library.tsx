import type { Quiz } from "../../contracts/quiz";
import { useLayoutEffect, useRef, useState } from "react";
import { getLanguage, t } from "../../i18n";
import {
  categories,
  openPublic,
  publicApi,
  PublicError,
  reports,
  type Card,
  type Filters,
  type Mine,
  type Page,
  type Preview,
  type Source,
} from "../../services/public-api";
import { createHttpApi } from "../../services/library-api";
import { exportQuizBundle, godotCannotPlay } from "../../services/bundles";
import { MemoryStorage } from "../../services/memory";
import { downloadBytes } from "../../services/shell";
import { parseQuiz } from "../../core/quiz";
import { Button, ConfirmDialog } from "../components";
import { useStageFocus } from "../motion";
import { Action, Load, SignInContext } from "./public-request";
import { Moderation } from "./public-mod";
import "../../styles/public-library.css";

interface Props {
  initialPid?: string;
  publishSource?: Source;
  signedIn: boolean;
  onClose: () => void;
  onPlay: (quiz: Quiz) => void;
  onCopy: (quiz: Quiz) => Promise<void>;
  onSignIn: (pid?: string, fresh?: boolean) => void;
}
export default function PublicLibrary(props: Props) {
  useStageFocus("main.pub");
  const source = props.signedIn ? props.publishSource : undefined;
  const [view, go] = useState<"discover" | "mine" | "publish" | "mod" | "preview">(
    source ? "publish" : props.initialPid ? "preview" : "discover",
  );
  const [pid, select] = useState(props.initialPid ?? "");
  const [filters, filter] = useState<Filters>({ q: "", category: "", language: "" });
  const show = (id: string) => {
    select(id);
    go("preview");
  };
  const [usageRevision, updateUsage] = useState(0);
  const signIn = (fresh: boolean) => props.onSignIn(view === "preview" ? pid : undefined, fresh);
  const account = props.signedIn ? (
    <Load key={view === "mine" ? usageRevision : "account"} read={publicApi.me}>
      {(me) => (
        <>
          {me.role === "admin" || me.role === "moderator" ? (
            <Button onClick={() => go("mod")}>{t("pub.mod")}</Button>
          ) : null}
          {me.bannedUntil && me.bannedUntil > Date.now() ? (
            <span role="alert">{t("pub.banned")}</span>
          ) : null}
          {view === "mine" && (
            <span>
              {t("pub.usage", {
                n: me.usage.publishesToday,
                max: me.limits.publishesPerDay,
                live: me.usage.live,
                cap: me.limits.live,
              })}
            </span>
          )}
          {view === "mod" && (me.role === "admin" || me.role === "moderator") && (
            <Moderation admin={me.role === "admin"} />
          )}
        </>
      )}
    </Load>
  ) : (
    <Button onClick={() => signIn(false)}>{t("pub.signIn")}</Button>
  );
  return (
    <SignInContext value={signIn}>
      <main className="pub" data-testid="public-library" tabIndex={-1}>
        <header className="pub-row">
          <h1>{t("pub.title")}</h1>
          <Button onClick={props.onClose}>{t("ui.close")}</Button>
        </header>
        <div className="pub-row">
          <Button
            variant={view === "discover" ? "primary" : "secondary"}
            onClick={() => go("discover")}
          >
            {t("pub.discover")}
          </Button>
          {props.signedIn && (
            <Button variant={view === "mine" ? "primary" : "secondary"} onClick={() => go("mine")}>
              {t("pub.mine")}
            </Button>
          )}
          {source && <Button onClick={() => go("publish")}>{t("pub.publish")}</Button>}
          {account}
        </div>
        {view === "discover" && (
          <>
            <form
              className="pub-row"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                filter({
                  q: field(data, "q"),
                  category: field(data, "category"),
                  language: field(data, "language").toLowerCase(),
                });
              }}
            >
              <label>
                {t("pub.search")}
                <input
                  className="input"
                  type="search"
                  name="q"
                  maxLength={100}
                  defaultValue={filters.q}
                />
              </label>
              <Category allowAll value={filters.category} />
              <Language value={filters.language} />
              <Button type="submit" variant="primary">
                {t("pub.find")}
              </Button>
            </form>
            <Load key={JSON.stringify(filters)} read={() => publicApi.discover(filters)}>
              {(page) => <Results initial={page} filters={filters} show={show} />}
            </Load>
          </>
        )}
        {view === "preview" && (
          <Load key={pid} read={() => publicApi.preview(pid)}>
            {(item) => <Details item={item} props={props} />}
          </Load>
        )}
        {props.signedIn && view === "mine" && (
          <Load read={publicApi.mine}>
            {({ items }, refresh) => (
              <div className="pub-stack">
                {!items.length && <p>{t("pub.none")}</p>}
                {items.map((item) => (
                  <Management
                    key={item.pid}
                    item={item}
                    refresh={() => {
                      refresh();
                      updateUsage((n) => n + 1);
                    }}
                    show={show}
                  />
                ))}
              </div>
            )}
          </Load>
        )}
        {view === "publish" && source && (
          <Load
            key={source.uid + source.hash + source.rev}
            read={async () => {
              const [mine, revisions] = await Promise.all([
                publicApi.mine(),
                createHttpApi().revisions(source.uid),
              ]);
              if (!revisions.ok) throw new PublicError(revisions.code);
              if (!revisions.value.some((r) => r.rev === source.rev && r.hash === source.hash))
                throw new PublicError("CONFLICT");
              return {
                existing: mine.items.find(
                  (i) => i.srcUid === source.uid && i.state !== "unpublished",
                ),
                revisions: revisions.value,
              };
            }}
          >
            {({ existing, revisions }) =>
              existing && existing.state !== "live" ? (
                <Management item={existing} refresh={() => go("mine")} show={show} />
              ) : (
                <Publish
                  source={source}
                  revisions={revisions}
                  existing={existing}
                  finish={() => go("mine")}
                />
              )
            }
          </Load>
        )}
        <footer>{t("pub.contact")}</footer>
      </main>
    </SignInContext>
  );
}
const field = (data: FormData, key: string) => String(data.get(key) ?? "").trim();
function Category({ value, allowAll }: { value: string; allowAll?: boolean }) {
  return (
    <label>
      {t("pub.category")}
      <select className="input" name="category" defaultValue={value}>
        {allowAll && <option value="">{t("pub.all")}</option>}
        {categories.map((c) => (
          <option key={c} value={c}>
            {t(`pub.${c}`)}
          </option>
        ))}
      </select>
    </label>
  );
}
function Language({ value, required = false }: { value: string; required?: boolean }) {
  return (
    <label>
      {t("pub.languageCode")}
      <input
        className="input"
        name="language"
        required={required}
        defaultValue={value}
        maxLength={2}
        pattern="[a-zA-Z]{2}"
        placeholder={t("pub.codeExample")}
      />
    </label>
  );
}
function Summary({ item }: { item: Card }) {
  return (
    <>
      <h2 dir="auto">{item.title}</h2>
      <span>
        {t(`pub.${item.category}`)} · {item.language.toUpperCase()}{" "}
        {item.credit && (
          <>
            · <bdi>{item.credit}</bdi>
          </>
        )}
      </span>
      {item.description && <p dir="auto">{item.description}</p>}
      <span>
        {t("pub.stats", {
          themes: item.themeCount,
          questions: item.questionCount,
          plays: item.plays,
          copies: item.copies,
        })}
      </span>
    </>
  );
}
function Results({
  initial,
  filters,
  show,
}: {
  initial: Page;
  filters: Filters;
  show: (id: string) => void;
}) {
  const [page, set] = useState(initial);
  if (!page.items.length && !page.next) return <p role="status">{t("pub.empty")}</p>;
  return (
    <>
      <div className="pub-grid">
        {page.items.map((item) => (
          <article key={item.pid} className="pub-stack">
            <Summary item={item} />
            <Button onClick={() => show(item.pid)}>{t("pub.preview")}</Button>
          </article>
        ))}
      </div>
      {page.next && (
        <Action>
          {(run) => (
            <Button
              onClick={() =>
                run(async () => {
                  const next = await publicApi.discover(filters, page.next ?? undefined);
                  set({ ...next, items: [...page.items, ...next.items] });
                })
              }
            >
              {t("pub.more")}
            </Button>
          )}
        </Action>
      )}
    </>
  );
}
function LinkField({ pid }: { pid: string }) {
  return (
    <label>
      {t("pub.link")}
      <input
        className="input"
        readOnly
        onFocus={(e) => e.currentTarget.select()}
        value={new URL("/discover?p=" + pid, location.origin).href}
      />
    </label>
  );
}
function Details({ item, props }: { item: Preview; props: Props }) {
  const current = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    return () => controller.abort();
  }, [item.pid, props.signedIn]);
  const [sent, setSent] = useState(false);
  const [godotWarning, setGodotWarning] = useState(false);
  return (
    <article className="pub-stack">
      <Summary item={item} />
      <span>
        {t(`pub.${item.visibility}`)} · {t("pub.version", { n: item.ver })}
      </span>
      <ul>
        {item.themes.map((theme, index) => (
          <li key={index}>
            <bdi>{theme.name}</bdi> ({theme.questions})
          </li>
        ))}
      </ul>
      <LinkField pid={item.pid} />
      {item.hasMedia ? (
        <p>{t("pub.media")}</p>
      ) : (
        <Action>
          {(run) => (
            <>
              <div className="pub-row">
                <Button
                  variant="primary"
                  onClick={() =>
                    run(async () =>
                      props.onPlay(parseQuiz((await openPublic(item.pid, "play")).doc, item.pid)),
                    )
                  }
                >
                  {t("pub.play")}
                </Button>
                <Button
                  onClick={() =>
                    run(async () => {
                      setGodotWarning(false);
                      const opened = await openPublic(item.pid, "copy");
                      const quiz = parseQuiz(opened.doc, item.pid);
                      const bundle = await exportQuizBundle(new MemoryStorage(), quiz);
                      downloadBytes(bundle.bytes, bundle.filename);
                      setGodotWarning(godotCannotPlay(quiz));
                    })
                  }
                >
                  {t("pub.download")}
                </Button>
                {props.signedIn ? (
                  <Button
                    onClick={() =>
                      run(async () => {
                        const request = current.current;
                        const opened = await openPublic(item.pid, "copy");
                        if (request && !request.signal.aborted)
                          await props.onCopy(parseQuiz(opened.doc));
                      })
                    }
                  >
                    {t("pub.copy")}
                  </Button>
                ) : (
                  <Button onClick={() => props.onSignIn(item.pid)}>{t("pub.signCopy")}</Button>
                )}
              </div>
              {godotWarning && <p role="status">{t("editor.exportGodot")}</p>}
            </>
          )}
        </Action>
      )}
      {props.signedIn &&
        (sent ? (
          <p role="status">{t("pub.sent")}</p>
        ) : (
          <details>
            <summary>{t("pub.report")}</summary>
            <Action>
              {(run) => (
                <form
                  className="pub-stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    run(async () => {
                      await publicApi.report(item, field(data, "category"), field(data, "detail"));
                      setSent(true);
                    });
                  }}
                >
                  <label>
                    {t("pub.reason")}
                    <select className="input" required name="category" defaultValue="">
                      <option value="" disabled>
                        {t("pub.choose")}
                      </option>
                      {reports.map((c) => (
                        <option key={c} value={c}>
                          {t(`pub.${c}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t("pub.detail")}
                    <textarea className="input" name="detail" maxLength={1000} />
                  </label>
                  <Button type="submit">{t("pub.send")}</Button>
                </form>
              )}
            </Action>
          </details>
        ))}
    </article>
  );
}

function Metadata({ title, item }: { title: string; item?: Mine }) {
  return (
    <>
      <label>
        {t("pub.name")}
        <input className="input" name="title" defaultValue={title.slice(0, 80)} maxLength={80} />
      </label>
      <label>
        {t("pub.description")}
        <textarea
          className="input"
          name="description"
          defaultValue={item?.description}
          maxLength={500}
        />
      </label>
      <div className="pub-row">
        <Category value={item?.category ?? "general"} />
        <Language required value={item?.language ?? getLanguage()} />
        <label>
          {t("pub.visibility")}
          <select className="input" name="visibility" defaultValue={item?.visibility ?? "unlisted"}>
            <option value="unlisted">{t("pub.unlisted")}</option>
            <option value="public">{t("pub.public")}</option>
          </select>
        </label>
        <label>
          {t("pub.credit")}
          <input className="input" name="credit" defaultValue={item?.credit ?? ""} maxLength={40} />
        </label>
      </div>
      {item && <p>{t("pub.oldLinks")}</p>}
    </>
  );
}
function metadata(data: FormData) {
  return {
    title: field(data, "title"),
    description: field(data, "description"),
    category: field(data, "category"),
    language: field(data, "language").toLowerCase(),
    visibility: field(data, "visibility"),
    credit: field(data, "credit") || null,
  };
}
function Publish({
  source,
  existing,
  revisions,
  finish,
}: {
  source: Source;
  existing: Mine | undefined;
  revisions: { rev: number; hash: string }[];
  finish: () => void;
}) {
  const [rev, choose] = useState(source.rev);
  const [ack, accept] = useState(false);
  const label = existing ? t("pub.update") : t("pub.publish");
  return (
    <article className="pub-stack">
      <h2>
        {label} · <bdi>{existing?.title ?? source.title}</bdi>
      </h2>
      <Action>
        {(run) => (
          <form
            className="pub-stack"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const selected = revisions.find((row) => row.rev === rev);
              if (!selected || !ack) return;
              const chosen = { ...source, rev, hash: selected.hash };
              run(async () => {
                if (existing) await publicApi.version(existing.pid, chosen);
                else await publicApi.publish(chosen, metadata(data));
                finish();
              });
            }}
          >
            <label>
              {t("pub.revision")}
              <select
                className="input"
                name="rev"
                value={rev}
                onChange={(e) => {
                  choose(Number(e.target.value));
                  accept(false);
                }}
              >
                {revisions.map((r) => (
                  <option key={r.rev} value={r.rev}>
                    {r.rev}
                  </option>
                ))}
              </select>
            </label>
            {existing ? (
              <p>
                {t(`pub.${existing.visibility}`)} · {t("pub.revision")} {existing.srcRev}
              </p>
            ) : (
              <Metadata title={source.title} />
            )}
            <p>{t("pub.media")}</p>
            <label className="check-row">
              <input
                name="ack"
                type="checkbox"
                checked={ack}
                required
                onChange={(e) => accept(e.target.checked)}
              />
              {t("pub.ack")}
            </label>
            <Button variant="primary" type="submit" disabled={!ack}>
              {label}
            </Button>
          </form>
        )}
      </Action>
    </article>
  );
}
function Management({
  item,
  refresh,
  show,
}: {
  item: Mine;
  refresh: () => void;
  show: (pid: string) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <article className="pub-stack">
      <Summary item={item} />
      <strong>
        {t(`pub.${item.state}`)} · {t(`pub.${item.visibility}`)} ·{" "}
        {t("pub.version", { n: item.ver })} · {t("pub.revision")} {item.srcRev}
      </strong>
      {item.reason && (
        <p>
          {t("pub.reason")} · {t(`pub.${item.reason}`)}
        </p>
      )}
      {item.state === "live" && (
        <>
          <LinkField pid={item.pid} />
          <Button onClick={() => show(item.pid)}>{t("pub.preview")}</Button>
          <details>
            <summary>{t("pub.edit")}</summary>
            <Action>
              {(run) => (
                <form
                  className="pub-stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    run(async () => {
                      await publicApi.patch(item, metadata(data));
                      refresh();
                    });
                  }}
                >
                  <Metadata title={item.title} item={item} />
                  <Button type="submit">{t("pub.save")}</Button>
                </form>
              )}
            </Action>
          </details>
        </>
      )}
      {item.appealed ? (
        <p>{t("pub.appealed")}</p>
      ) : (
        ["review", "quarantined", "removed"].includes(item.state) && (
          <Action>
            {(run) => (
              <form
                className="pub-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = field(new FormData(e.currentTarget), "appeal");
                  run(async () => {
                    if (!text) throw new PublicError("BAD_REQUEST");
                    await publicApi.appeal(item.pid, text);
                    refresh();
                  });
                }}
              >
                <label>
                  {t("pub.appeal")}
                  <textarea className="input" required maxLength={2000} name="appeal" />
                </label>
                <Button type="submit">{t("pub.send")}</Button>
              </form>
            )}
          </Action>
        )
      )}
      {item.state !== "removed" && item.state !== "unpublished" && (
        <Action>
          {(run) => (
            <>
              <Button onClick={() => setConfirm(true)}>{t("pub.withdraw")}</Button>
              <ConfirmDialog
                open={confirm}
                title={t("pub.withdraw")}
                message={t("pub.warning")}
                confirmLabel={t("pub.withdraw")}
                onCancel={() => setConfirm(false)}
                onConfirm={() => {
                  setConfirm(false);
                  run(async () => {
                    await publicApi.withdraw(item.pid);
                    refresh();
                  });
                }}
              />
            </>
          )}
        </Action>
      )}
    </article>
  );
}
