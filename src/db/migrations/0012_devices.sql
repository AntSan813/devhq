-- Paired devices (devhq v2).
--
-- The dashboard can be reached from the home network, so a change that comes
-- from anything but this machine needs a device that was paired once with
-- `devhq pair`. Reads stay open.
--
-- devices: one row per paired browser.
--   token_hash    SHA-256 (hex) of the random token in the device's cookie.
--                 The token itself is never stored.
--   paired_at     Epoch ms.
--   last_seen_at  Epoch ms of the device's last change. NULL until then.
--   revoked_at    Epoch ms of `devhq pair --revoke`. NULL while it may act.
--
-- pairing_codes: the one-time codes `devhq pair` prints, valid 10 minutes.
--   code_hash     SHA-256 (hex) of the code. The code itself is never stored.
--   name          The --name given to `devhq pair`, the page's suggestion.
--   redeemed_at   Epoch ms it was used. A code is used at most once.
--   device_id     The device it paired.

CREATE TABLE devices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  token_hash   TEXT    NOT NULL UNIQUE,
  paired_at    INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);

CREATE TABLE pairing_codes (
  code_hash   TEXT    PRIMARY KEY,
  name        TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  redeemed_at INTEGER,
  device_id   INTEGER REFERENCES devices(id)
);
