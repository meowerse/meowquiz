import type { SyncEngine, SyncStatus } from "../../services/library-sync";

/** What the operator and editor need to know about the active cloud space (type-only import: no chunk cost). */
export interface CloudHandle {
  engine: SyncEngine;
  sub: string;
  /** Account cache key (`accounts/<k>/`): the device-local namespace, never the raw subject. */
  key: string;
  status: SyncStatus;
  pending: number;
}

export interface HostProps {
  storage: import("../../contracts/storage").StorageAdapter;
  cloud?: CloudHandle | undefined;
  /**
   * The shell's own sign-out (locks/removes the right space, stops sync, queues the logout on the
   * ROOT storage, clears the identity). `after` runs once it is done. Absent while no account space exists.
   */
  requestSignOut?: ((after: () => void) => void) | undefined;
  initialQuiz?: string | undefined;
  otherLibrary?:
    | {
        storage: import("../../contracts/storage").StorageAdapter;
        select: (id: string) => void;
        engine: SyncEngine;
        status: SyncStatus;
      }
    | undefined;
  discovery?: {
    signedIn: boolean;
    publishSource?: import("../../services/public-api").Source;
    onSignIn: (pid?: string, fresh?: boolean) => void;
    onCopy: (quiz: import("../../contracts/quiz").Quiz) => Promise<void>;
  };
  bar?: import("react").ReactNode;
}
