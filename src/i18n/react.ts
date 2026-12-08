import { useSyncExternalStore } from "react";
import { getLanguage, subscribeLanguage, type Language } from "./index";

/** Re-renders the calling root when the language changes; children re-render with it. */
export function useLanguage(): Language {
  return useSyncExternalStore(subscribeLanguage, getLanguage);
}
