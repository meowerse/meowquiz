import { createContext, useContext, type ReactNode } from "react";
import type { StorageAdapter } from "../contracts/storage";

interface Services {
  storage: StorageAdapter;
}

const ServicesContext = createContext<Services | null>(null);

export function ServicesProvider({
  storage,
  children,
}: {
  storage: StorageAdapter;
  children: ReactNode;
}) {
  return <ServicesContext.Provider value={{ storage }}>{children}</ServicesContext.Provider>;
}

export function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("ServicesProvider отсутствует");
  return services;
}
