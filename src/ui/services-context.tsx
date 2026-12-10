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
