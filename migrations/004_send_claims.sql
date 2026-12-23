-- One row per route and day, written BEFORE a message goes out.
-- If the service dies mid-send the row survives, so a restart knows a message may already
-- have been delivered and does not send a second one.
CREATE TABLE IF NOT EXISTS send_claims (
  route_id TEXT NOT NULL,
  local_day TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  target_resolved_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending','unconfirmed','sent')),
  claimed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (route_id, local_day),
  FOREIGN KEY (route_id) REFERENCES routes (id),
  FOREIGN KEY (quote_id) REFERENCES quotes (id)
);
