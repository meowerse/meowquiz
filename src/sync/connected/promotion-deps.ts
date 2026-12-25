import type { SyncApi } from "../../contracts/library";
import type { StorageAdapter } from "../../contracts/storage";
import { createHttpApi } from "../../services/library-api";
import { loadWorkspace } from "../../services/persistence";
import { createRoom } from "./api";
import { uploadMissingMedia } from "./media";
import { closeRoomWithToken, type PromotionDeps } from "./promotion";
import type { AuthSession } from "./session";
import { writeStored } from "./stored";

/**
 * The one wiring of a promotion run, shared by the Online panel and the moved-online banner (a
 * retry from either must handle MEDIA_MISSING by uploading from this device).
 */
export function promotionDeps(
  auth: AuthSession,
  storage: StorageAdapter,
  api: Pick<SyncApi, "putMedia"> = createHttpApi(),
): PromotionDeps {
  return {
    storage,
    create: async (b) => {
      const { settings } = await loadWorkspace(storage);
      const retry = { key: b.key, token: b.token };
      return createRoom(auth, b.quiz, b.teams, b.seed, retry, settings.quizAppearance);
    },
    saveCreds: (creds) => writeStored({ ...creds, createdAt: Date.now(), sub: auth.sub }),
    closeRoom: closeRoomWithToken,
    uploadMissing: (missing, source) => uploadMissingMedia(api, storage, source, missing),
  };
}
