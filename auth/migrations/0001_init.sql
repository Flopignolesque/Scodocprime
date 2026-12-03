-- Base du Worker auth. Par défaut : aucune donnée personnelle en clair.
-- Nonces des enveloppes (anti-rejeu, gardés 4 min).
CREATE TABLE nonces (n TEXT PRIMARY KEY, exp INTEGER NOT NULL);
-- Compteurs de tentatives : clé = empreinte HMAC (IP, identifiant) ou id public de session, + paquet de temps.
CREATE TABLE rl (k TEXT PRIMARY KEY, exp INTEGER NOT NULL, c INTEGER NOT NULL);
-- Échecs de connexion (tous comptes confondus) par tranche de 10 min, pour l'alerte de pic.
CREATE TABLE alerts (bucket INTEGER PRIMARY KEY, fails INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0);
