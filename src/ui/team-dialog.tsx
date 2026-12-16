import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { Team } from "../contracts/session";
import { QUIZ_LIMITS } from "../contracts/quiz";
import { cleanText } from "../core/text";
import { t } from "../i18n";
import { Button, IconButton, TeamDot, useDialogDismiss } from "./components";
import { Icon } from "./icons";

export interface TeamDialogProps {
  open: boolean;
  /** Every team, active and archived: archived rows stay restorable. */
  teams: Team[];
  currentTeamId: string | null;
  hasHistory: (teamId: string) => boolean;
  onAdd: (name: string) => void;
  onRename: (teamId: string, name: string) => void;
  onColor: (teamId: string, colorIndex: number) => void;
  onMove: (teamId: string, direction: "up" | "down") => void;
  onAdjustScore: (teamId: string, delta: number) => void;
  onRemove: (teamId: string) => void;
  onArchive: (teamId: string) => void;
  onRestore: (teamId: string) => void;
  onClose: () => void;
  /** Remote pending/offline or not an operator: every control is read-only. */
  disabled?: boolean;
}

interface TeamManageRowProps {
  team: Team;
  teams: Team[];
  index: number;
  activeCount: number;
  currentTeamId: string | null;
  hasHistory: boolean;
  disabled: boolean;
  editing: boolean;
  onEditingChange: (id: string | null) => void;
  onRename: (teamId: string, name: string) => void;
  onColor: (teamId: string, colorIndex: number) => void;
  onMove: (teamId: string, direction: "up" | "down") => void;
  onAdjustScore: (teamId: string, delta: number) => void;
  onRemove: (teamId: string) => void;
  onArchive: (teamId: string) => void;
}

function TeamManageRow({
  team,
  teams,
  index,
  activeCount,
  currentTeamId,
  hasHistory,
  disabled,
  editing,
  onEditingChange,
  onRename,
  onColor,
  onMove,
  onAdjustScore,
  onRemove,
  onArchive,
}: TeamManageRowProps) {
  const [draft, setDraft] = useState(team.name);
  const [error, setError] = useState("");
  const errorId = useId();
  const current = team.id === currentTeamId;
  const canRemove =
    !disabled && !hasHistory && teams.length > QUIZ_LIMITS.minTeams && activeCount > 1;
  const canArchive = !disabled && hasHistory && activeCount > 1;

  const startRename = (): void => {
    setDraft(team.name);
    setError("");
    onEditingChange(team.id);
  };

  const submitRename = (event: FormEvent): void => {
    event.preventDefault();
    if (disabled) return;
    const cleaned = cleanText(draft);
    if (!cleaned) {
      setError(t("teamMenu.errEmpty"));
      return;
    }
    if (
      teams.some(
        (other) => other.id !== team.id && other.name.toLowerCase() === cleaned.toLowerCase(),
      )
    ) {
      setError(t("teamMenu.errDuplicate"));
      return;
    }
    setError("");
    onEditingChange(null);
    if (cleaned !== team.name) onRename(team.id, cleaned);
  };

  return (
    <li
      className={`team-manage-row ${current ? "is-current" : ""}`.trim()}
      data-testid="team-row"
      data-team-id={team.id}
      data-team-name={team.name}
    >
      <div className="team-manage-main">
        <TeamDot colorIndex={team.colorIndex} />
        {editing ? (
          <form className="team-manage-edit" onSubmit={submitRename}>
            <input
              className="input team-manage-input"
              data-testid="team-rename-input"
              aria-label={t("teamMenu.nameLabel", { name: team.name })}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              placeholder={t("teamMenu.namePlaceholder")}
              value={draft}
              maxLength={80}
              autoFocus
              onChange={(event) => {
                setDraft(event.target.value);
                setError("");
              }}
            />
            <button
              type="submit"
              className="icon-button"
              aria-label={t("teamMenu.saveName")}
              disabled={disabled}
              data-testid="team-rename-save"
            >
              <Icon name="check" size={20} />
            </button>
            <IconButton
              name="x"
              label={t("teamMenu.cancelRename")}
              onClick={() => onEditingChange(null)}
            />
          </form>
        ) : (
          <span className="team-manage-name">{team.name}</span>
        )}
        <span className="team-manage-score tabular" aria-live="polite" aria-atomic="true">
          <span className="visually-hidden">{t("score.teamLabel", { name: team.name })} </span>
          {team.score}
        </span>
        {current ? (
          <span className="badge badge-ok" data-testid="team-current-badge">
            {t("teamMenu.current")}
          </span>
        ) : null}
      </div>
      {editing ? null : (
        <div className="team-manage-actions">
          <IconButton
            name="pencil"
            label={t("teamMenu.rename", { name: team.name })}
            disabled={disabled}
            onClick={startRename}
          />
          <select
            className="input team-color-select"
            aria-label={t("teamMenu.color", { name: team.name })}
            value={team.colorIndex}
            disabled={disabled}
            onChange={(event) => onColor(team.id, Number(event.target.value))}
          >
            {Array.from({ length: QUIZ_LIMITS.maxTeams }, (_, colorIndex) => (
              <option key={colorIndex} value={colorIndex}>
                {t("teamMenu.colorOption", { index: colorIndex + 1 })}
              </option>
            ))}
          </select>
          <IconButton
            name="chevronUp"
            label={t("teamMenu.moveUp", { name: team.name })}
            disabled={disabled || index === 0}
            onClick={() => onMove(team.id, "up")}
          />
          <IconButton
            name="chevronDown"
            label={t("teamMenu.moveDown", { name: team.name })}
            disabled={disabled || index === activeCount - 1}
            onClick={() => onMove(team.id, "down")}
          />
          <IconButton
            name="minus"
            label={t("score.minus100", { name: team.name })}
            disabled={disabled}
            onClick={() => onAdjustScore(team.id, -100)}
          />
          <IconButton
            name="plus"
            label={t("score.plus100", { name: team.name })}
            disabled={disabled}
            onClick={() => onAdjustScore(team.id, 100)}
          />
          {canRemove ? (
            <IconButton
              name="trash"
              label={t("teamMenu.remove", { name: team.name })}
              disabled={disabled}
              onClick={() => {
                setError("");
                onRemove(team.id);
              }}
            />
          ) : null}
          {canArchive ? (
            <IconButton
              name="archive"
              label={t("teamMenu.archive", { name: team.name })}
              disabled={disabled}
              onClick={() => {
                setError("");
                onArchive(team.id);
              }}
            />
          ) : null}
        </div>
      )}
      {editing && error ? (
        <p className="field-error team-manage-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

/**
 * Mid-game team management shared by the host and the phone operator.
 * One native dialog keeps validation, focus trapping and touch targets identical.
 */
export function TeamDialog({
  open,
  teams,
  currentTeamId,
  hasHistory,
  onAdd,
  onRename,
  onColor,
  onMove,
  onAdjustScore,
  onRemove,
  onArchive,
  onRestore,
  onClose,
  disabled = false,
}: TeamDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [editingId, setEditingId] = useState<string | null>(null);
  const dismiss = useDialogDismiss(onClose, false, open);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) {
      dialog.returnValue = "cancel";
      dialog.close();
    }
    if (!open) setEditingId(null);
  }, [open]);

  const active = teams.filter((team) => !team.archived);
  const archived = teams.filter((team) => team.archived === true);
  const atLimit = teams.length >= QUIZ_LIMITS.maxTeams;
  const nextDefaultName = (): string => {
    const used = new Set(teams.map((team) => team.name.toLowerCase()));
    const base = t("team.default", { index: teams.length + 1 });
    let name = base;
    let suffix = 2;
    while (used.has(name.toLowerCase())) {
      name = `${base} (${suffix})`;
      suffix += 1;
    }
    return name;
  };

  return (
    <dialog
      ref={ref}
      className="dialog team-dialog"
      aria-labelledby={titleId}
      data-testid="team-dialog"
      {...dismiss}
      onClose={onClose}
    >
      <div className="dialog-panel">
        <div className="team-manage-heading">
          <h2 id={titleId} className="dialog-title">
            {t("teamMenu.title")}
          </h2>
          <p className="hint" data-testid="team-count">
            {t("teamMenu.count", { count: teams.length, max: QUIZ_LIMITS.maxTeams })}
          </p>
        </div>
        <p className="hint">{t("teamMenu.hint")}</p>

        <Button
          variant="secondary"
          icon="plus"
          data-testid="team-add"
          disabled={disabled || atLimit}
          onClick={() => onAdd(nextDefaultName())}
        >
          {t("teamMenu.add")}
        </Button>
        {atLimit ? (
          <p className="hint" data-testid="team-limit">
            {t("teamMenu.errLimit", { max: QUIZ_LIMITS.maxTeams })}
          </p>
        ) : null}

        <ul className="team-manage-list" aria-label={t("teamMenu.title")}>
          {active.map((team, index) => (
            <TeamManageRow
              key={team.id}
              team={team}
              teams={teams}
              index={index}
              activeCount={active.length}
              currentTeamId={currentTeamId}
              hasHistory={hasHistory(team.id)}
              disabled={disabled}
              editing={editingId === team.id}
              onEditingChange={setEditingId}
              onRename={onRename}
              onColor={onColor}
              onMove={onMove}
              onAdjustScore={onAdjustScore}
              onRemove={onRemove}
              onArchive={onArchive}
            />
          ))}
        </ul>

        {archived.length > 0 ? (
          <section className="team-archived" aria-labelledby={`${titleId}-archived`}>
            <h3 id={`${titleId}-archived`} className="team-archived-title">
              {t("teamMenu.archived")}
            </h3>
            <p className="hint">{t("teamMenu.archivedHint")}</p>
            <ul className="team-manage-list">
              {archived.map((team) => (
                <li
                  key={team.id}
                  className="team-manage-row is-archived"
                  data-testid="team-archived-row"
                  data-team-id={team.id}
                  data-team-name={team.name}
                >
                  <div className="team-manage-main">
                    <TeamDot colorIndex={team.colorIndex} />
                    <span className="team-manage-name">{team.name}</span>
                    <span
                      className="team-manage-score tabular"
                      aria-live="polite"
                      aria-atomic="true"
                    >
                      <span className="visually-hidden">
                        {t("score.teamLabel", { name: team.name })}{" "}
                      </span>
                      {team.score}
                    </span>
                    <span className="badge">{t("teamMenu.archived")}</span>
                  </div>
                  <div className="team-manage-actions">
                    <IconButton
                      name="undo"
                      label={t("teamMenu.restore", { name: team.name })}
                      disabled={disabled}
                      onClick={() => onRestore(team.id)}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="dialog-actions">
          <Button variant="primary" onClick={onClose} data-testid="team-dialog-done">
            {t("ui.done")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
