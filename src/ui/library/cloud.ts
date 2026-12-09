import type { SyncEngine, SyncStatus } from "../../services/library-sync";

/** What the operator and editor need to know about the active cloud space (type-only import: no chunk cost). */
export interface CloudHandle {
  engine: SyncEngine;
  sub: string;
  status: SyncStatus;
  pending: number;
}

export interface HostProps {
  storage: import("../../contracts/storage").StorageAdapter;
  cloud?: CloudHandle | undefined;
  /** Rendered above the menu while no game is running (space switch, sync status, library button). */
  bar?: import("react").ReactNode;
}
