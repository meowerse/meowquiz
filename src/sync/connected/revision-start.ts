import type { SyncApi } from "../../contracts/library";
import { t } from "../../i18n";
import { ApiError, createRoom, definitiveRefusal, newCreateAttempt, type DeviceCreds } from "./api";
import type { AuthSession } from "./session";

// Kept per revision until the room exists or the server refuses for good, so a retry after a lost
// answer returns the same room (same key and owner token), exactly like a promotion.
const attempts = new Map<string, { key: string; token: string }>();

/**
 * Start a connected game from a saved library revision (design 5.3): no seed, no promotion record.
 * The doc is fetched (the room hashes it itself), then `POST /api/rooms {quiz, createKey}`.
 */
export async function startFromRevision(
  api: Pick<SyncApi, "get">,
  auth: AuthSession,
  uid: string,
  rev: number,
  create: typeof createRoom = createRoom,
): Promise<DeviceCreds> {
  const got = await api.get(uid, rev);
  if (!got.ok) throw new ApiError(got.status, got.code);
  const id = `${uid}:${rev}`;
  const attempt = attempts.get(id) ?? newCreateAttempt();
  attempts.set(id, attempt);
  try {
    const creds = await create(
      auth,
      got.value.doc,
      [1, 2].map((index) => t("team.default", { index })),
      undefined,
      attempt,
    );
    attempts.delete(id);
    return creds;
  } catch (error) {
    if (definitiveRefusal(error)) attempts.delete(id);
    throw error;
  }
}
