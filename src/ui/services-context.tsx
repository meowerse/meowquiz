import { createContext, useContext, type ReactNode } from "react";
import type { StorageAdapter } from "../contracts/storage";
import { t } from "../i18n";
import type { CloudHandle } from "./library/cloud";

interface Services {
  storage: StorageAdapter;
  /** Set only while the cloud space is active (cloud library flag on). */
  cloud?: CloudHandle;
  /** See `HostProps.requestSignOut`. Set only under the library shell with an account space. */
  requestSignOut?: (after: () => void) => void;
}

const ServicesContext = createContext<Services | null>(null);

/**
 * Connected rooms only: where inline images come from. Set by the remote page and the connected
 * display with a device-token fetch (`sync/connected/media.ts`); `null` (local games) keeps reading
 * the local media store. Never a URL: a source resolves to a `Blob` shown as a `blob:` URL.
 */
export const MediaSourceContext = createContext<((file: string) => Promise<Blob | null>) | null>(
  null,
);

export function ServicesProvider({
  storage,
  cloud,
  requestSignOut,
  children,
}: {
  storage: StorageAdapter;
  cloud?: CloudHandle | undefined;
  requestSignOut?: ((after: () => void) => void) | undefined;
  children: ReactNode;
}) {
  return (
    <ServicesContext.Provider
      value={{
        storage,
        ...(cloud ? { cloud } : {}),
        ...(requestSignOut ? { requestSignOut } : {}),
      }}
    >
      {children}
    </ServicesContext.Provider>
  );
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error(t("err.noServices"));
  return services;
}
