-- Dispositivos (un iPhone con la app instalada) y su suscripción Web Push.
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  subscription TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Seguimientos de un tren. "data" guarda el seguimiento completo en JSON;
-- "state" y "next_check_at" se repiten como columnas para buscar rápido.
CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  next_check_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watches_due ON watches (state, next_check_at);
CREATE INDEX IF NOT EXISTS idx_watches_device ON watches (device_id);
