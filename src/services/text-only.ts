import { imageRefs } from "../core/rich-text";

/** Applies only to uploads. Device storage, backups and local games still support images. */
export const textOnly = import.meta.env.VITE_MQ_TEXT_ONLY === "1";

// Match the server's whole-document check, including tokens in preserved extension fields.
export function blockedOnline(quiz: unknown): boolean {
  return textOnly && imageRefs(JSON.stringify(quiz)).length > 0;
}
