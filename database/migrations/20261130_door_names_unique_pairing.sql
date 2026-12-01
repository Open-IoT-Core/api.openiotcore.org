-- OpenIoTCore: nombres de puertas y códigos de emparejamiento únicos.
-- Ejecutar una vez en instalaciones existentes después de respaldar la base de datos.

BEGIN;

ALTER TABLE dispositivos_cerradura
  ADD COLUMN IF NOT EXISTS nombre VARCHAR(100);

UPDATE dispositivos_cerradura
SET nombre = CASE
  WHEN ubicacion IS NOT NULL
   AND BTRIM(ubicacion) <> ''
   AND ubicacion <> 'Pendiente de vinculación'
    THEN LEFT(BTRIM(ubicacion), 100)
  ELSE 'Puerta sin nombre'
END
WHERE nombre IS NULL OR BTRIM(nombre) = '';

ALTER TABLE dispositivos_cerradura
  ALTER COLUMN nombre SET DEFAULT 'Puerta sin nombre';

ALTER TABLE dispositivos_cerradura
  ALTER COLUMN nombre SET NOT NULL;

-- Si ya existen códigos duplicados, conserva uno y fuerza a los demás
-- a generar un código nuevo al anunciarse de nuevo.
WITH duplicados AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY UPPER(codigo_vinculacion)
           ORDER BY codigo_expira_en DESC NULLS LAST, id
         ) AS fila
  FROM dispositivos_cerradura
  WHERE codigo_vinculacion IS NOT NULL
)
UPDATE dispositivos_cerradura d
SET codigo_vinculacion = NULL,
    codigo_expira_en = NULL
FROM duplicados x
WHERE d.id = x.id AND x.fila > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_dispositivos_codigo_vinculacion
  ON dispositivos_cerradura (UPPER(codigo_vinculacion))
  WHERE codigo_vinculacion IS NOT NULL;

COMMIT;
