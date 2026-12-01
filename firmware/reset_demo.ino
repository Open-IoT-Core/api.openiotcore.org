/*
  OpenIoTCore - Reset de fábrica para demostraciones
  ---------------------------------------------------
  Este sketch se carga TEMPORALMENTE en el ESP32 para dejarlo como recién
  configurado antes de una demostración.

  BORRA:
    - Preferences "cfg": SSID, contraseña Wi-Fi, host, puerto, device_id,
      estado de configuración y cualquier otro valor del namespace.
    - Preferences "access_cache": permisos RFID y nombres guardados en NVS.
    - Preferences "event_queue": eventos de auditoría pendientes de envío.
    - Credenciales Wi-Fi guardadas por el stack de ESP32 (WiFi.disconnect).

  NO BORRA:
    - La dirección MAC/eFuse del ESP32.
    - La base de datos del servidor.
    - Archivos ni datos externos al ESP32.

  IMPORTANTE:
    - Los eventos pendientes de "event_queue" se pierden definitivamente.
      Sincroniza la cerradura antes de ejecutar este reset si necesitas conservarlos.
    - Después de ver RESET COMPLETADO, vuelve a cargar el firmware normal:
      firmware/cerradura_inteligente.ino
    - Este sketch no abre ni cierra la cerradura. Mantiene ambos relés apagados
      (módulos activos en LOW: HIGH = apagado).
*/

#include <Arduino.h>
#include <Preferences.h>
#include <WiFi.h>

#define RELAY_1_PIN 26
#define RELAY_2_PIN 27

static bool clearNamespace(const char* namespaceName) {
  Preferences prefs;

  if (!prefs.begin(namespaceName, false)) {
    Serial.printf("[RESET] ERROR: no se pudo abrir namespace '%s'.\n", namespaceName);
    return false;
  }

  const bool ok = prefs.clear();
  prefs.end();

  if (ok) {
    Serial.printf("[RESET] Namespace '%s' limpiado.\n", namespaceName);
  } else {
    Serial.printf("[RESET] ERROR al limpiar namespace '%s'.\n", namespaceName);
  }

  return ok;
}

void setup() {
  Serial.begin(115200);
  delay(1000);

  // Asegurar estado inactivo de los relés activos en LOW.
  digitalWrite(RELAY_1_PIN, HIGH);
  digitalWrite(RELAY_2_PIN, HIGH);
  pinMode(RELAY_1_PIN, OUTPUT);
  pinMode(RELAY_2_PIN, OUTPUT);

  Serial.println();
  Serial.println("========================================");
  Serial.println(" OpenIoTCore - RESET PARA DEMOSTRACION");
  Serial.println("========================================");
  Serial.println("[RESET] Limpiando configuracion local...");
  Serial.println("[RESET] Los eventos offline pendientes tambien se eliminaran.");

  bool ok = true;

  // Configuración, credenciales Wi-Fi propias de OpenIoTCore y device_id.
  ok = clearNamespace("cfg") && ok;

  // Tarjetas RFID autorizadas y nombres cacheados en el ESP32.
  ok = clearNamespace("access_cache") && ok;

  // Cola persistente de auditoría aún no confirmada por el servidor.
  ok = clearNamespace("event_queue") && ok;

  // Borrar también la configuración de estación guardada por el stack Wi-Fi.
  WiFi.disconnect(true, true);
  WiFi.mode(WIFI_OFF);
  delay(250);

  // Volver a asegurar que ningún relé se active durante el proceso.
  digitalWrite(RELAY_1_PIN, HIGH);
  digitalWrite(RELAY_2_PIN, HIGH);

  Serial.println("----------------------------------------");

  if (ok) {
    Serial.println("[RESET] RESET COMPLETADO.");
    Serial.println("[RESET] NVS local y Wi-Fi guardado eliminados.");
    Serial.println("[RESET] La MAC del ESP32 se ha conservado.");
    Serial.println("[RESET] Ahora carga cerradura_inteligente.ino.");
  } else {
    Serial.println("[RESET] RESET INCOMPLETO. Revisa los errores anteriores.");
  }

  Serial.println("========================================");
}

void loop() {
  // El reset se ejecuta una sola vez. No se reinicia automáticamente
  // para evitar repetir el proceso continuamente.
  digitalWrite(RELAY_1_PIN, HIGH);
  digitalWrite(RELAY_2_PIN, HIGH);
  delay(1000);
}
