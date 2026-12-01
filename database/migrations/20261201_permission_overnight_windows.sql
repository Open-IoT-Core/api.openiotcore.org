-- Permite reglas que cruzan medianoche (por ejemplo, 22:00 -> 06:00).
-- La validación de cada regla usa America/Lima y asigna la franja al día en que inicia.
ALTER TABLE permisos
  DROP CONSTRAINT IF EXISTS chk_rango_horas;

ALTER TABLE permisos
  ADD CONSTRAINT chk_rango_horas
  CHECK (hora_inicio <> hora_fin);
