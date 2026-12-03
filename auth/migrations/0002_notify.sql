-- Option « notifications site fermé » (désactivée par défaut, activée seulement à la demande).
-- Identifiants chiffrés en enveloppe : une clé (DEK) aléatoire par compte chiffre {identifiant, mot de passe},
-- la DEK est elle-même chiffrée par la clé maîtresse (secret du Worker, version kv). AAD = identifiant du compte (pub).
-- Notes : seulement des empreintes HMAC des notes déjà vues, jamais les notes.
CREATE TABLE IF NOT EXISTS notify (
  pub TEXT PRIMARY KEY,
  kv INTEGER NOT NULL,
  wdek TEXT NOT NULL,
  creds TEXT NOT NULL,
  seen TEXT NOT NULL DEFAULT '[]',
  created INTEGER NOT NULL,
  last_ok INTEGER NOT NULL
);
