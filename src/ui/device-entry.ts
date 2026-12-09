import { t } from "../i18n";

/** Name of the top-bar button that used to open only the projector: a connected build offers every device there. */
export function deviceEntryLabel(): string {
  return __MQ_CONNECTED__ ? t("dev.title") : t("ui.projector");
}
