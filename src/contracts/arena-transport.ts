import type {
  ArenaSettings,
  ArenaView,
  HostCommand,
  ParticipantReply,
  PlayerFrame,
  ResultsFrame,
} from "./arena";
import type { QuizWire } from "./quiz";

export const ARENA_PROTOCOL = "meowquiz.room.v2";
export const ARENA_API = "/api/rooms/arena";
// POST ARENA_API with cookie, x-device-token (43 base64url chars), createKey (22).
export interface ArenaCreate {
  quiz: QuizWire;
  settings: ArenaSettings;
  createKey: string;
}
export interface ArenaCreated {
  roomId: string;
  deviceId: string;
  code: string;
  viewerCode: string;
  expiresAt: number;
}
// POST ARENA_API + "/join" or "/viewer" with {code}. Use distinct 8-character codes.
// A player join may carry a 22-character admission key: retrying the same key returns the same seat.
export interface ArenaJoined {
  roomId: string;
  token: string;
  expiresAt: number;
  nick?: string;
}
export type ArenaRole = "owner" | "operator" | "player" | "viewer";
export interface ArenaRosterEntry {
  pid: string;
  nick: string;
  genNick: string;
  kicked: boolean;
  locked: boolean;
  renames: number;
  points: number;
}
export interface ArenaState {
  t: "state";
  role: ArenaRole;
  view: ArenaView;
  serverNow: number;
  rev: number;
  epoch: number;
  code: string;
  // Host only
  viewerCode?: string;
  roster?: ArenaRosterEntry[];
  progress?: { answered: number; total: number; ids: string[] };
}
// WS ARENA_API + "/" + roomId + "/ws", [ARENA_PROTOCOL, "tok." + token].
// Automatic state or results on upgrade. Raw "hb" every 20 s is transport liveness
// (Workers auto-response, never gameplay RTT); JSON ping/pong measures RTT by nonce.
export type ArenaClientFrame =
  | Extract<PlayerFrame, { t: "answer" | "rename" }>
  | { t: "cmd"; rev: number; epoch: number; command: HostCommand }
  | { t: "close" }
  | { t: "pong"; nonce: string }
  | Extract<ResultsFrame, { t: "results_ack" | "results_discard" }>;
export type ArenaServerFrame =
  | ArenaState
  | ParticipantReply
  | { t: "ping"; nonce: string }
  | { t: "ack"; id: string; rev: number }
  | { t: "error"; code: string; id?: string }
  | Exclude<ResultsFrame, { t: "results_ack" | "results_discard" }>;
