-- Recovery records contain no raw command, approval code, or transport text.
CREATE TABLE control_intents (
  inbound_id INTEGER PRIMARY KEY REFERENCES inbound_messages(id) ON DELETE CASCADE,
  recovery TEXT NOT NULL CHECK (recovery IN (
    'status', 'help', 'permissions', 'projects', 'models', 'efforts',
    'first', 'archived', 'unknownCommand', 'check'
  ))
) STRICT;

CREATE TABLE delivery_failures (
  client_id TEXT NOT NULL REFERENCES outbox(client_id) ON DELETE CASCADE,
  channel INTEGER NOT NULL CHECK (channel IN (0, 1)),
  kind TEXT NOT NULL CHECK (kind IN (
    'api', 'auth-expired', 'cancelled', 'delivery-unknown', 'http',
    'invalid-response', 'send-refused', 'other'
  )),
  ret INTEGER,
  errcode INTEGER,
  http_status INTEGER,
  at_ms INTEGER NOT NULL,
  retry_at_ms INTEGER NOT NULL CHECK (retry_at_ms >= at_ms),
  PRIMARY KEY (client_id, channel)
) STRICT;
CREATE UNIQUE INDEX one_channel_backoff ON delivery_failures(channel) WHERE channel = 1;

CREATE TABLE terminal_retries (
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unavailable', 'unconfirmed', 'handoff')),
  attempts INTEGER NOT NULL CHECK (attempts > 0),
  retry_at_ms INTEGER NOT NULL,
  PRIMARY KEY (thread_id, turn_id),
  FOREIGN KEY (thread_id, turn_id)
    REFERENCES terminal_notification_jobs(thread_id, turn_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX pending_inbound ON inbound_messages(id) WHERE body IS NOT NULL;
