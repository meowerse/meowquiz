import { lazy, Suspense } from "react";
import type { Quiz } from "../contracts/quiz";
import type { GameSession } from "../core/session";
import { t } from "../i18n";
import { Button } from "./components";
import { Sheet } from "./sheet";

// Online play is its own chunk: an offline-only build never contains it (see __MQ_CONNECTED__).
const OnlinePanel = __MQ_CONNECTED__
  ? lazy(() => import("./screens/connect").then((m) => ({ default: m.OnlinePanel })))
  : () => null;

/** The one entry for every screen and phone of a game; the local projector window stays here. */
export function DevicesSheet({
  open,
  onClose,
  viewerConnected,
  onToggleProjector,
  quiz,
  game,
  teamCount,
  onOnline,
  onPromotion,
}: {
  open: boolean;
  onClose: () => void;
  viewerConnected: boolean;
  onToggleProjector: () => void;
  quiz: Quiz | null;
  game: GameSession | null;
  teamCount: number;
  onOnline: () => void;
  onPromotion?: () => void;
}) {
  return (
    <Sheet open={open} title={t("dev.title")} onClose={onClose} testid="devices-sheet">
      <section className="rp-group">
        <h3 className="rp-title">{t("dev.here")}</h3>
        <ul className="rp-list">
          <li>
            <span className="rp-name">{t("dev.thisScreen")}</span>
            <span className="rp-presence is-live">
              <span className="rp-dot" aria-hidden="true" />
              {t("dev.operator")}
            </span>
          </li>
          <li>
            <span className="rp-name">{t("dev.projector")}</span>
            <span
              className={`rp-presence ${viewerConnected ? "is-live" : ""}`.trim()}
              data-testid="devices-projector-state"
            >
              <span className="rp-dot" aria-hidden="true" />
              {viewerConnected ? t("connect.display.live") : t("dev.off")}
            </span>
          </li>
        </ul>
        <div className="rp-actions">
          <Button
            variant="secondary"
            icon="monitor"
            data-testid="devices-projector"
            onClick={onToggleProjector}
          >
            {viewerConnected ? t("dev.projectorClose") : t("dev.projectorOpen")}
          </Button>
        </div>
        <p className="hint">{t("dev.projectorHint")}</p>
      </section>
      {__MQ_CONNECTED__ ? (
        <section className="rp-group">
          <h3 className="rp-title">{t("dev.online")}</h3>
          <Suspense fallback={null}>
            <OnlinePanel
              quiz={quiz}
              game={game}
              teamCount={teamCount}
              intent={null}
              onOnline={onOnline}
              {...(onPromotion ? { onPromotion } : {})}
            />
          </Suspense>
        </section>
      ) : null}
    </Sheet>
  );
}
