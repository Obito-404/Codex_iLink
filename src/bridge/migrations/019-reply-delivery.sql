-- A reply's class survives a restart without changing its wire client_id.
CREATE TABLE reply_delivery (
  client_id TEXT PRIMARY KEY REFERENCES outbox(client_id) ON DELETE CASCADE,
  query_group TEXT,
  refusals INTEGER NOT NULL DEFAULT 0 CHECK (refusals >= 0),
  first_refusal_ms INTEGER,
  isolated_at_ms INTEGER
) STRICT;
CREATE INDEX isolated_replies ON reply_delivery(isolated_at_ms) WHERE isolated_at_ms IS NOT NULL;
