-- Room media pins (design 2026-12-10 section 4.4). Additive. A live pin (until > now) protects a
-- library media object from GC while a connected room shows it; `until` is the backstop when the
-- room's own unpin is lost.
CREATE TABLE IF NOT EXISTS room_pins (
  room_id TEXT NOT NULL, sub TEXT NOT NULL, name TEXT NOT NULL, until INTEGER NOT NULL,
  PRIMARY KEY (room_id, name)
);
CREATE INDEX IF NOT EXISTS rp_name ON room_pins (sub, name);
