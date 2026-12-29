-- Per-attempt samples. No text, project, account or WeChat identifiers.
CREATE TABLE runtime_samples (
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('sent', 'failed', 'queue', 'matched', 'missed')),
  duration_ms INTEGER CHECK (duration_ms >= 0),
  retried INTEGER NOT NULL DEFAULT 0 CHECK (retried IN (0,1)),
  recovered INTEGER NOT NULL DEFAULT 0 CHECK (recovered IN (0,1)),
  inbound_row INTEGER UNIQUE REFERENCES inbound_messages(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX runtime_samples_time ON runtime_samples(at_ms);
-- Only unconfirmed items need a durable retry marker.
CREATE TABLE delivery_attempts (
  client_id TEXT PRIMARY KEY REFERENCES outbox(client_id) ON DELETE CASCADE,
  manual INTEGER NOT NULL DEFAULT 0 CHECK (manual IN (0,1))
) STRICT;
INSERT INTO delivery_attempts(client_id)
  SELECT DISTINCT client_id FROM delivery_failures;
INSERT OR IGNORE INTO delivery_attempts(client_id)
  SELECT client_id FROM reply_delivery WHERE refusals > 0;

-- Preserve all outstanding control intents, including uncertain actions.
CREATE TABLE control_intents_new (
  inbound_id INTEGER PRIMARY KEY REFERENCES inbound_messages(id) ON DELETE CASCADE,
  recovery TEXT NOT NULL CHECK (recovery IN (
    'status', 'stats', 'help', 'permissions', 'projects', 'models', 'efforts',
    'first', 'archived', 'unknownCommand', 'check'
  ))
) STRICT;
INSERT INTO control_intents_new SELECT inbound_id, recovery FROM control_intents;
DROP TABLE control_intents;
ALTER TABLE control_intents_new RENAME TO control_intents;
