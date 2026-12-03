-- Sessions du site web (cookie __Host-sid). Seule l'empreinte SHA-256 du cookie est stockée.
-- pub_id : identifiant public de la session, lié aux enveloppes chiffrées et aux blobs scellés.
-- user_id : compte du mode en ligne lié à cette session (NULL = notes seulement).
CREATE TABLE IF NOT EXISTS web_sessions (
  id_hash TEXT PRIMARY KEY,
  pub_id TEXT NOT NULL UNIQUE,
  csrf TEXT NOT NULL,
  user_id INTEGER,
  created INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS web_sessions_user ON web_sessions(user_id);
