-- Evita duplicar eventos cuando el ESP32 reintenta un lote tras perder el ACK.
CREATE TABLE IF NOT EXISTS offline_event_receipts (
  event_id VARCHAR(80) PRIMARY KEY,
  dispositivo_id VARCHAR(32) NOT NULL REFERENCES dispositivos_cerradura(id) ON DELETE CASCADE,
  recibido_en TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_offline_event_receipts_device
  ON offline_event_receipts (dispositivo_id, recibido_en DESC);
