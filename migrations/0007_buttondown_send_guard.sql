CREATE TABLE buttondown_send_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reserved_at INTEGER NOT NULL
);
