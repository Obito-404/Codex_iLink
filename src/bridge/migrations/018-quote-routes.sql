-- A message receipt is useful for routing even after its text is erased.
-- Removal of the confirmed outbox row (retention or rebind) removes the link.
CREATE TABLE quote_routes (
  client_id TEXT PRIMARY KEY REFERENCES outbox(client_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  controller_user_id TEXT NOT NULL,
  server_message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms >= 0)
) STRICT;
CREATE INDEX quote_routes_lookup
  ON quote_routes(account_id, controller_user_id, server_message_id, expires_at_ms);

ALTER TABLE bindings ADD COLUMN via_quote INTEGER NOT NULL DEFAULT 0
  CHECK(via_quote IN (0, 1));
