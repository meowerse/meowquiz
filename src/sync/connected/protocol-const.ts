/** Wire constants shared with `rooms/protocol.ts` (kept here so the app bundle never imports zod). */
export const SUBPROTOCOL = "meowquiz.room.v1";
export const CLOSE_REVOKED = 4001;
export const CLOSE_CLOSED = 4002;
export const CLOSE_ROLE_CHANGED = 4003;
/** A privileged device without a live session of its own account: sign in again. */
export const CLOSE_SESSION = 4401;
