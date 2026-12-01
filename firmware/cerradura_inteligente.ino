/*
  OpenIoTCore - Firmware ESP32
  Sistema de Control de Acceso Físico Inteligente

  Funciones:
  1. Si el dispositivo NO tiene WiFi configurado, levanta un Access Point
     ("OpenIoTCore-Setup") con un portal cautivo original y completo con escaneo de redes.
  2. Una vez configurado, se conecta a la red WiFi y opera con normalidad:
     - Genera un CÓDIGO DE VINCULACIÓN DE 8 DÍGITOS (ej: AEIO-4283) con vigencia de 1 hora.
     - Muestra el código en la pantalla OLED si el dispositivo aún no ha sido vinculado por un usuario.
     - Valida tarjetas RFID contra la API de OpenIoTCore (/api/v1/access/validate).
     - Soporta conexiones HTTP (puerto 4000) y HTTPS (puerto 443 / SSL / TLS).
     - Conexión WebSocket (WS / WSS) activa para recibir comandos de APERTURA REMOTA desde la Web.
     - Sincronización de credenciales offline (/api/v1/access/offline-sync).
     - Muestra estado en el OLED SSD1327 y controla la cerradura mediante dos relés.

  PINES PRESERVADOS SIN MODIFICAR:
    RC522 -> SPI (SCK=18, MISO=19, MOSI=23, SS=5, RST=4)
    OLED  -> I2C (SDA=21, SCL=22)
    RELE 1 -> GPIO26 (apertura, activo en LOW)
    RELE 2 -> GPIO27 (cierre, activo en LOW)
*/

#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <SPI.h>
#include <MFRC522.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1327.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <time.h>
#include <sys/time.h>

// ============================================================
// PINES EXACTOS DEL CÓDIGO ORIGINAL (SIN MODIFICAR)
// ============================================================
#define RFID_SCK   18
#define RFID_MISO  19
#define RFID_MOSI  23
#define RFID_SS    5
#define RFID_RST   4

#define OLED_SDA   21
#define OLED_SCL   22

#define RELAY_1_PIN 26
#define RELAY_2_PIN 27
const unsigned long TIEMPO_PULSO = 500;

// LEDS / BUZZER OPCIONALES (GPIOs libres)
#define LED_GREEN_PIN 12
#define LED_RED_PIN   14
#define BUZZER_PIN    15

// ============================================================
// CONFIGURACIÓN DE RED / API
// ============================================================
const char* AP_SSID = "OpenIoTCore-Setup";
const char* AP_PASS = "openiotcore123";

// Configuración de Servidor Backend OpenIoTCore
String apiHost           = "api.openiotcore.org"; // Se puede cambiar o guardar en NVS
int    apiPort           = 443;
const char* API_VALIDATE_URI = "/api/v1/access/validate";

// Tiempo que la cerradura/servo permanece "abierta"
const unsigned long DURACION_APERTURA_MS = 10000; // Tiempo abierta antes del pulso de cierre
const unsigned long TIMEOUT_WIFI_MS = 15000;

// ============================================================
// ESTADO GLOBAL
// ============================================================
Preferences cfgPrefs;        // namespace "cfg"
Preferences cachePrefs;     // namespace "access_cache"
Preferences eventQueuePrefs; // namespace "event_queue"

DNSServer dnsServer;
WebServer webServer(80);
WebSocketsClient webSocket;
const byte DNS_PORT = 53;

MFRC522 rfid(RFID_SS, RFID_RST);
Adafruit_SSD1327 display(128, 128, &Wire, -1);

bool modoAP = false;
bool cerraduraAbierta = false;
bool dispositivoVinculado = false;
unsigned long tiempoActivacion = 0;
unsigned long lastHeartbeat = 0;
unsigned long lastOfflineSync = 0;
unsigned long pairingCodeGeneratedAt = 0;

String deviceId;
String wifiSsid;
String wifiPass;
String pairingCode = "";

// ============================================================
// ESTRUCTURAS DE BUFFER OFFLINE Y DECLARACIONES
// ============================================================
struct EventoOffline {
  String eventId;
  String uid;
  String evento;
  String razon;
  uint64_t timestampEpoch;
};

// Cola persistente en NVS. No se elimina ningún evento hasta recibir ACK del backend.
const int MAX_OFFLINE_EVENTS = 32;
EventoOffline colaEventos[MAX_OFFLINE_EVENTS];
int numEventosOffline = 0;
bool envioColaEnCurso = false;
unsigned long ultimoEnvioCola = 0;

void abrirCerradura();
void syncOfflineCredentials();
void vaciarColaEventosOffline();
void cargarColaEventosPersistida();
void confirmarColaEventos(JsonArray eventIds);
String claveEventoCola(int index) {
  return "e" + String(index);
}

void cargarColaEventosPersistida() {
  numEventosOffline = 0;
  uint8_t guardados = eventQueuePrefs.getUChar("count", 0);
  if (guardados > MAX_OFFLINE_EVENTS) guardados = MAX_OFFLINE_EVENTS;

  for (int i = 0; i < guardados; i++) {
    String key = claveEventoCola(i);
    String raw = eventQueuePrefs.getString(key.c_str(), "");
    if (raw.length() == 0) continue;

    DynamicJsonDocument doc(384);
    if (deserializeJson(doc, raw)) {
      Serial.printf("[OFFLINE-QUEUE] Registro NVS %d dañado; se omite.\\n", i);
      continue;
    }

    const char* eventId = doc["event_id"] | "";
    const char* uid = doc["uid_hex"] | "";
    const char* evento = doc["evento"] | "";
    const char* razon = doc["razon"] | "";

    if (!eventId[0] || !uid[0] || !evento[0]) continue;

    colaEventos[numEventosOffline].eventId = String(eventId);
    colaEventos[numEventosOffline].uid = String(uid);
    colaEventos[numEventosOffline].evento = String(evento);
    colaEventos[numEventosOffline].razon = String(razon);
    colaEventos[numEventosOffline].timestampEpoch = doc["timestamp_epoch"] | 0ULL;
    numEventosOffline++;
  }

  Serial.printf("[OFFLINE-QUEUE] Recuperados %d eventos pendientes desde NVS.\\n", numEventosOffline);
}

void encolarEventoOffline(const String& uid, const String& evento, const String& razon) {
  if (numEventosOffline >= MAX_OFFLINE_EVENTS) {
    Serial.println("[OFFLINE-QUEUE] Cola llena. No se puede persistir otro evento; revisar conexión.");
    return;
  }

  char randomHex[17];
  snprintf(
    randomHex,
    sizeof(randomHex),
    "%08lx%08lx",
    (unsigned long)esp_random(),
    (unsigned long)esp_random()
  );

  EventoOffline nuevo;
  nuevo.eventId = deviceId + "-" + String(randomHex);
  nuevo.uid = uid;
  nuevo.uid.toUpperCase();
  nuevo.evento = evento;
  nuevo.razon = razon;
  time_t now = time(nullptr);
  nuevo.timestampEpoch = (now > 1700000000) ? (uint64_t)now : 0ULL;

  StaticJsonDocument<384> doc;
  doc["event_id"] = nuevo.eventId;
  doc["uid_hex"] = nuevo.uid;
  doc["evento"] = nuevo.evento;
  doc["razon"] = nuevo.razon;
  if (nuevo.timestampEpoch > 0) doc["timestamp_epoch"] = nuevo.timestampEpoch;

  String serialized;
  serializeJson(doc, serialized);

  String key = claveEventoCola(numEventosOffline);
  if (eventQueuePrefs.putString(key.c_str(), serialized) == 0) {
    Serial.println("[OFFLINE-QUEUE] No se pudo escribir el evento en NVS.");
    return;
  }

  if (eventQueuePrefs.putUChar("count", (uint8_t)(numEventosOffline + 1)) == 0) {
    eventQueuePrefs.remove(key.c_str());
    Serial.println("[OFFLINE-QUEUE] No se pudo actualizar el contador NVS.");
    return;
  }

  colaEventos[numEventosOffline] = nuevo;
  numEventosOffline++;

  Serial.printf(
    "[OFFLINE-QUEUE] Evento persistido (%d/%d): %s %s\\n",
    numEventosOffline,
    MAX_OFFLINE_EVENTS,
    nuevo.uid.c_str(),
    nuevo.evento.c_str()
  );
}

void confirmarColaEventos(JsonArray eventIds) {
  if (numEventosOffline == 0 || eventIds.isNull()) return;

  bool todosConfirmados = true;
  for (int i = 0; i < numEventosOffline; i++) {
    bool encontrado = false;
    for (JsonVariant idValue : eventIds) {
      const char* confirmedId = idValue.as<const char*>();
      if (confirmedId && colaEventos[i].eventId == String(confirmedId)) {
        encontrado = true;
        break;
      }
    }
    if (!encontrado) {
      todosConfirmados = false;
      break;
    }
  }

  // El backend procesa el lote en una sola transacción: se limpia la cola
  // completa únicamente cuando confirma todos los identificadores pendientes.
  if (!todosConfirmados) {
    Serial.println("[WS-ACK] ACK parcial o incompleto. Se conserva la cola para reintentar.");
    envioColaEnCurso = false;
    return;
  }

  eventQueuePrefs.clear();
  eventQueuePrefs.putUChar("count", 0);
  numEventosOffline = 0;
  envioColaEnCurso = false;
  Serial.println("[WS-ACK] Backend confirmó el COMMIT. Cola NVS vaciada.");
}

void vaciarColaEventosOffline() {
  if (numEventosOffline == 0 || !webSocket.isConnected()) return;

  // Si se perdió el ACK, reintenta el mismo lote. El backend deduplica por event_id.
  if (envioColaEnCurso) {
    if (millis() - ultimoEnvioCola < 7000) return;
    Serial.println("[OFFLINE-QUEUE] Timeout esperando ACK; se reintentará el lote.");
    envioColaEnCurso = false;
  }

  DynamicJsonDocument doc(8192);
  doc["event"] = "offline_events_batch";
  JsonArray eventsArr = doc.createNestedArray("events");

  for (int i = 0; i < numEventosOffline; i++) {
    JsonObject evObj = eventsArr.createNestedObject();
    evObj["event_id"] = colaEventos[i].eventId;
    evObj["uid_hex"] = colaEventos[i].uid;
    evObj["evento"] = colaEventos[i].evento;
    evObj["razon"] = colaEventos[i].razon;
    if (colaEventos[i].timestampEpoch > 0) {
      evObj["timestamp_epoch"] = colaEventos[i].timestampEpoch;
    }
  }

  String payload;
  if (serializeJson(doc, payload) == 0) {
    Serial.println("[OFFLINE-QUEUE] Error serializando lote. Se conserva en NVS.");
    return;
  }

  if (webSocket.sendTXT(payload)) {
    envioColaEnCurso = true;
    ultimoEnvioCola = millis();
    Serial.printf("[OFFLINE-QUEUE] Enviado lote de %d eventos; esperando ACK del servidor.\\n", numEventosOffline);
  } else {
    Serial.println("[OFFLINE-QUEUE] No se pudo enviar por WebSocket. Se conserva en NVS.");
  }
}

void eliminarDeCacheLocal(const String& uid);
void actualizarCacheLocal(const String& uid, bool permitido, const String& nombreUsuario = "");
bool consultarCacheLocal(const String& uid, String& nombreUsuario);

// ============================================================
// UTILIDADES DE PANTALLA OLED
// ============================================================
// ============================================================
// UTILIDADES DE PANTALLA OLED USER-FRIENDLY
// ============================================================
void mostrarPantallaIdle() {
  display.clearDisplay();
  display.setTextColor(SSD1327_WHITE);
  display.setTextSize(1);
  display.setCursor(14, 2);
  display.println("OpenIoTCore");
  display.drawFastHLine(0, 14, 128, SSD1327_WHITE);

  if (!dispositivoVinculado) {
    display.setCursor(0, 22);
    display.println("Red: " + (wifiSsid != "" ? wifiSsid : "Sin Red"));
    display.setCursor(0, 40);
    display.println("Cod. Vinculacion:");
    
    display.setTextSize(2);
    display.setCursor(6, 60);
    display.println(pairingCode != "" ? pairingCode : "-------");
    
    display.setTextSize(1);
    display.setCursor(0, 96);
    display.println("Vigente: 1 hora");
  } else {
    display.setCursor(0, 22);
    display.println("Red WiFi:");
    display.setCursor(0, 36);
    display.println(wifiSsid != "" ? wifiSsid : "Conectado");
    
    display.drawFastHLine(0, 52, 128, SSD1327_WHITE);
    
    display.setCursor(0, 68);
    display.println("Acerca tu tarjeta");
    display.setCursor(0, 84);
    display.println("RFID para ingresar");
  }

  display.display();
}

void mostrarPantallaBienvenido(const String& nombre) {
  display.clearDisplay();
  display.setTextColor(SSD1327_WHITE);
  display.setTextSize(1);
  display.setCursor(14, 2);
  display.println("OpenIoTCore");
  display.drawFastHLine(0, 14, 128, SSD1327_WHITE);

  display.setCursor(12, 24);
  display.println("!Bienvenido!");

  String nameShow = (nombre != "") ? nombre : "Usuario";
  display.setTextSize(2);
  display.setCursor(0, 46);
  if (nameShow.length() > 8) {
    display.setTextSize(1);
    display.setCursor(0, 52);
  }
  display.println(nameShow);

  display.drawFastHLine(0, 76, 128, SSD1327_WHITE);
  display.setTextSize(1);
  display.setCursor(8, 92);
  display.println("Acceso Concedido");

  display.display();
}

void mostrarPantallaDenegado() {
  display.clearDisplay();
  display.setTextColor(SSD1327_WHITE);
  display.setTextSize(1);
  display.setCursor(14, 2);
  display.println("OpenIoTCore");
  display.drawFastHLine(0, 14, 128, SSD1327_WHITE);

  display.setCursor(10, 32);
  display.println("ACCESO DENEGADO");

  display.drawFastHLine(0, 52, 128, SSD1327_WHITE);

  display.setCursor(0, 68);
  display.println("Tarjeta no");
  display.setCursor(0, 84);
  display.println("autorizada");

  display.display();
}

void mostrarMensaje(const String& linea1, const String& linea2 = "", const String& linea3 = "") {
  display.clearDisplay();
  display.setTextColor(SSD1327_WHITE);
  display.setTextSize(1);
  display.setCursor(14, 2);
  display.println("OpenIoTCore");
  display.drawFastHLine(0, 14, 128, SSD1327_WHITE);
  display.setCursor(0, 24);
  display.println(linea1);
  if (linea2 != "") {
    display.setCursor(0, 48);
    display.println(linea2);
  }
  if (linea3 != "") {
    display.setCursor(0, 72);
    display.println(linea3);
  }
  display.display();
}

// Genera un código de vinculación de 8 caracteres (ej: AEIO-4283)
String generarCodigoVinculacion() {
  const char chars[] = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  uint32_t r = esp_random();
  randomSeed(micros() + r);
  String code = "";
  for (int i = 0; i < 4; i++) {
    code += chars[esp_random() % strlen(chars)];
  }
  code += "-";
  for (int i = 0; i < 4; i++) {
    code += chars[esp_random() % strlen(chars)];
  }
  return code;
}

// ============================================================
// PORTAL CAUTIVO ORIGINAL (CON ESCANEO Y DISEÑO ORIGINAL)
// ============================================================
const char PORTAL_HTML[] PROGMEM = R"HTML(
<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Configurar OpenIoTCore</title>
<style>
  body{font-family:Arial,Helvetica,sans-serif;background:#101826;color:#e6ebf0;
       margin:0;padding:24px;display:flex;justify-content:center;}
  .card{background:#16212c;padding:24px;border-radius:10px;max-width:360px;width:100%;}
  h1{font-size:18px;margin:0 0 4px;color:#e8a33d;}
  p{font-size:13px;color:#93a3b1;margin:0 0 16px;}
  label{display:block;font-size:12px;margin:14px 0 6px;color:#c4d0da;}
  input,select{width:100%;padding:10px;border-radius:6px;border:1px solid #2a3947;
       background:#0e1720;color:#e6ebf0;box-sizing:border-box;font-size:14px;}
  button{margin-top:20px;width:100%;padding:12px;border:none;border-radius:6px;
       background:#e8a33d;color:#101826;font-weight:bold;font-size:14px;cursor:pointer;}
  button:disabled{background:#4a4030;color:#8a8a8a;cursor:not-allowed;}
  button.secundario{background:transparent;border:1px solid #2a3947;color:#c4d0da;
       font-weight:normal;margin-top:8px;}
  .red-lista{max-height:220px;overflow-y:auto;border:1px solid #2a3947;border-radius:6px;}
  .red-item{display:flex;justify-content:space-between;align-items:center;
       padding:10px 12px;font-size:13px;cursor:pointer;border-bottom:1px solid #1c2733;}
  .red-item:last-child{border-bottom:none;}
  .red-item:hover{background:#1c2733;}
  .red-item.seleccionada{background:#233042;}
  .red-nombre{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px;}
  .red-tag{font-size:10px;padding:2px 6px;border-radius:4px;margin-left:8px;flex-shrink:0;}
  .red-tag.abierta{background:#3a2a1a;color:#e8a33d;}
  .red-tag.segura{background:#1a2e2a;color:#6fb98f;}
  .cargando{padding:14px;font-size:13px;color:#93a3b1;text-align:center;}
  .aviso-riesgo{display:none;margin-top:14px;padding:12px;border-radius:6px;
       background:#2a1a1a;border:1px solid #6b2c2c;font-size:12px;color:#f0b4ae;line-height:1.5;}
  .aviso-riesgo.visible{display:block;}
  .aviso-riesgo label{display:flex;align-items:flex-start;gap:8px;color:#f0b4ae;
       margin-top:10px;font-size:12px;}
  .aviso-riesgo input[type=checkbox]{width:auto;margin-top:2px;}
  .manual-toggle{font-size:12px;color:#7fa8d9;text-align:right;margin-top:8px;cursor:pointer;
       text-decoration:underline;}
  #campo-manual{display:none;margin-top:6px;}
</style>
</head>
<body>
  <div class="card">
    <h1>OpenIoTCore &middot; Configuración</h1>
    <p>Elige la red WiFi del local para conectar este nodo.</p>

    <div id="lista-redes" class="red-lista">
      <div class="cargando">Buscando redes cercanas...</div>
    </div>
    <div class="manual-toggle" id="toggle-manual">¿No aparece tu red? Ingrésala manualmente</div>
    <div id="campo-manual">
      <label for="ssid_manual">Nombre de la red (SSID)</label>
      <input type="text" id="ssid_manual" placeholder="Nombre exacto de la red">
    </div>

    <form action="/save" method="POST" id="form-config">
      <input type="hidden" id="ssid" name="ssid" required>

      <label for="pass">Contraseña</label>
      <input type="password" id="pass" name="pass" placeholder="Selecciona una red primero">

      <div class="aviso-riesgo" id="aviso-riesgo">
        ⚠️ Esta red no tiene contraseña (es una red abierta). Se recomienda
        usar una red con contraseña (WPA2/WPA3).
        <label>
          <input type="checkbox" id="acepto-riesgo">
          Entiendo el riesgo y quiero continuar de todas formas.
        </label>
      </div>

      <label for="host">Servidor Backend (IP o Host)</label>
      <input type="text" id="host" name="host" value="%API_HOST%">

      <label for="port">Puerto Backend</label>
      <input type="number" id="port" name="port" value="%API_PORT%">

      <p class="small" style="color:#93a3b1;margin-top:12px;">ID único de la puerta: se obtiene automáticamente de la MAC del ESP32 y no debe modificarse.</p>

      <button type="submit" id="btn-guardar" disabled>Selecciona una red primero</button>
      <button type="button" class="secundario" id="btn-rescan">Buscar redes de nuevo</button>
    </form>
  </div>

<script>
  var redSeleccionada = null;
  var listaEl = document.getElementById('lista-redes');
  var ssidInput = document.getElementById('ssid');
  var passInput = document.getElementById('pass');
  var avisoEl = document.getElementById('aviso-riesgo');
  var aceptoRiesgo = document.getElementById('acepto-riesgo');
  var btnGuardar = document.getElementById('btn-guardar');

  function actualizarBotonGuardar() {
    if (!redSeleccionada) {
      btnGuardar.disabled = true;
      btnGuardar.textContent = 'Selecciona una red primero';
      return;
    }
    if (!redSeleccionada.secure && !aceptoRiesgo.checked) {
      btnGuardar.disabled = true;
      btnGuardar.textContent = 'Confirma que entiendes el riesgo';
      return;
    }
    btnGuardar.disabled = false;
    btnGuardar.textContent = 'Guardar y conectar';
  }

  function seleccionarRed(ssid, secure) {
    redSeleccionada = { ssid: ssid, secure: secure };
    ssidInput.value = ssid;

    document.querySelectorAll('.red-item').forEach(function (el) {
      el.classList.toggle('seleccionada', el.dataset.ssid === ssid);
    });

    if (secure) {
      avisoEl.classList.remove('visible');
      aceptoRiesgo.checked = false;
      passInput.placeholder = 'Contraseña de ' + ssid;
      passInput.disabled = false;
      passInput.required = true;
    } else {
      avisoEl.classList.add('visible');
      passInput.value = '';
      passInput.placeholder = 'No aplica (red abierta)';
      passInput.disabled = true;
      passInput.required = false;
    }
    actualizarBotonGuardar();
  }

  function pintarRedes(redes) {
    if (!redes.length) {
      listaEl.innerHTML = '<div class="cargando">No se encontraron redes. Intenta de nuevo.</div>';
      return;
    }
    var vistos = {};
    redes = redes.filter(function (r) {
      if (vistos[r.ssid]) return false;
      vistos[r.ssid] = true;
      return r.ssid.length > 0;
    });
    redes.sort(function (a, b) { return b.rssi - a.rssi; });

    listaEl.innerHTML = '';
    redes.forEach(function (r) {
      var item = document.createElement('div');
      item.className = 'red-item';
      item.dataset.ssid = r.ssid;
      item.innerHTML = '<span class="red-nombre">' + r.ssid + '</span>' +
        '<span class="red-tag ' + (r.secure ? 'segura' : 'abierta') + '">' +
        (r.secure ? 'Protegida' : 'Abierta') + '</span>';
      item.addEventListener('click', function () { seleccionarRed(r.ssid, r.secure); });
      listaEl.appendChild(item);
    });
  }

  var intentos = 0;
  function buscarRedes() {
    listaEl.innerHTML = '<div class="cargando">Buscando redes cercanas...</div>';
    intentos = 0;
    poll();
  }

  function poll() {
    fetch('/scan').then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
      .then(function (r) {
        if (r.status === 200) {
          pintarRedes(r.data);
        } else if (intentos < 8) {
          intentos++;
          setTimeout(poll, 1200);
        } else {
          listaEl.innerHTML = '<div class="cargando">No se pudo completar el escaneo.</div>';
        }
      })
      .catch(function () {
        listaEl.innerHTML = '<div class="cargando">Error al buscar redes.</div>';
      });
  }

  document.getElementById('btn-rescan').addEventListener('click', buscarRedes);
  aceptoRiesgo.addEventListener('change', actualizarBotonGuardar);

  document.getElementById('toggle-manual').addEventListener('click', function () {
    var campo = document.getElementById('campo-manual');
    var visible = campo.style.display === 'block';
    campo.style.display = visible ? 'none' : 'block';
  });

  document.getElementById('ssid_manual').addEventListener('input', function (e) {
    if (e.target.value.trim().length > 0) {
      seleccionarRed(e.target.value.trim(), true);
    }
  });

  buscarRedes();
</script>
</body>
</html>
)HTML";

void handlePortalRoot() {
  String html = String(PORTAL_HTML);
  html.replace("%API_HOST%", apiHost);
  html.replace("%API_PORT%", String(apiPort));
  webServer.send(200, "text/html", html);
}

String escaparJson(const String& texto) {
  String out;
  out.reserve(texto.length() + 4);
  for (size_t i = 0; i < texto.length(); i++) {
    char c = texto[i];
    if (c == '"' || c == '\\') out += '\\';
    out += c;
  }
  return out;
}

void handlePortalScan() {
  int n = WiFi.scanComplete();

  if (n == WIFI_SCAN_FAILED) {
    WiFi.scanNetworks(true, false);
    webServer.send(202, "application/json", "[]");
    return;
  }
  if (n == WIFI_SCAN_RUNNING) {
    webServer.send(202, "application/json", "[]");
    return;
  }

  String json = "[";
  for (int i = 0; i < n; i++) {
    if (i > 0) json += ",";
    bool esAbierta = (WiFi.encryptionType(i) == WIFI_AUTH_OPEN);
    json += "{\"ssid\":\"" + escaparJson(WiFi.SSID(i)) + "\",";
    json += "\"rssi\":" + String(WiFi.RSSI(i)) + ",";
    json += "\"secure\":" + String(esAbierta ? "false" : "true") + "}";
  }
  json += "]";
  WiFi.scanDelete();

  webServer.send(200, "application/json", json);
}

void handlePortalSave() {
  String ssid = webServer.arg("ssid");
  String pass = webServer.arg("pass");
  String host  = webServer.arg("host");
  int port    = webServer.arg("port").toInt();

  if (port <= 0) port = 443;
  if (host == "") host = "api.openiotcore.org";

  cfgPrefs.putString("ssid", ssid);
  cfgPrefs.putString("pass", pass);
  cfgPrefs.putString("host", host);
  cfgPrefs.putInt("port", port);
  cfgPrefs.putBool("configured", true);

  webServer.send(200, "text/html",
    "<html><body style='font-family:sans-serif;background:#101826;color:#6fb98f;text-align:center;padding-top:60px;'>"
    "<h2>Configuración guardada exitosamente</h2>"
    "<p style='color:#e6ebf0;'>El dispositivo se reiniciará para conectarse a " + ssid + "...</p>"
    "</body></html>");

  delay(1500);
  ESP.restart();
}

void handlePortalNotFound() {
  webServer.sendHeader("Location", "http://192.168.4.1/", true);
  webServer.send(302, "text/plain", "");
}

void iniciarPortalCautivo() {
  modoAP = true;
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(AP_SSID, AP_PASS);
  WiFi.scanNetworks(true);

  IPAddress apIP = WiFi.softAPIP();
  dnsServer.start(DNS_PORT, "*", apIP);

  webServer.on("/", handlePortalRoot);
  webServer.on("/scan", HTTP_GET, handlePortalScan);
  webServer.on("/save", HTTP_POST, handlePortalSave);
  webServer.onNotFound(handlePortalNotFound);
  webServer.begin();

  Serial.println("[AP] Portal Cautivo activo.");
  Serial.print("[AP] SSID: "); Serial.println(AP_SSID);
  Serial.print("[AP] IP:   "); Serial.println(apIP);

  mostrarMensaje("Modo Config:", String("Red: ") + AP_SSID, "IP: 192.168.4.1");
}

// ============================================================
// REGISTRO DE CÓDIGO DE VINCULACIÓN (8 DÍGITOS / 1 HORA)
// ============================================================
void anunciarCodigoVinculacion() {
  if (WiFi.status() != WL_CONNECTED) return;

  String cleanHost = apiHost;
  cleanHost.replace("http://", "");
  cleanHost.replace("https://", "");
  bool isSSL = (apiPort == 443 || apiHost.startsWith("https://"));

  String protocol = isSSL ? "https://" : "http://";
  String url = protocol + cleanHost;
  if (apiPort != 80 && apiPort != 443) {
    url += ":" + String(apiPort);
  }
  url += "/api/v1/access/announce-pairing";

  // En caso de colisión extremadamente improbable, el backend devuelve 409
  // con code=PAIRING_CODE_COLLISION y se genera un nuevo código temporal.
  for (uint8_t intento = 0; intento < 4; intento++) {
    pairingCode = generarCodigoVinculacion();
    pairingCodeGeneratedAt = millis();

    HTTPClient http;
    WiFiClientSecure secureClient;
    bool beginOk = false;

    if (isSSL) {
      secureClient.setInsecure();
      beginOk = http.begin(secureClient, url);
    } else {
      beginOk = http.begin(url);
    }

    if (!beginOk) {
      Serial.println("[PAIRING] No se pudo iniciar la solicitud HTTP.");
      return;
    }

    http.addHeader("Content-Type", "application/json");
    StaticJsonDocument<256> doc;
    doc["device_id"] = deviceId;
    doc["pairing_code"] = pairingCode;
    doc["mac_address"] = WiFi.macAddress();

    String body;
    serializeJson(doc, body);
    int httpCode = http.POST(body);
    String responseBody = http.getString();
    http.end();

    if (httpCode == 200) {
      Serial.println("[PAIRING] Código temporal registrado: " + pairingCode);
      return;
    }

    if (httpCode == 409) {
      DynamicJsonDocument errorDoc(256);
      if (!deserializeJson(errorDoc, responseBody)) {
        const char* errorCode = errorDoc["code"] | "";
        if (strcmp(errorCode, "PAIRING_CODE_COLLISION") == 0) {
          Serial.println("[PAIRING] Colisión de código; generando otro...");
          continue;
        }
      }
    }

    Serial.printf("[PAIRING] Error al registrar código. HTTP: %d\n", httpCode);
    Serial.println("[PAIRING] Respuesta: " + responseBody);
    return;
  }

  Serial.println("[PAIRING] No se pudo reservar un código único tras 4 intentos.");
}

void verificarEstadoVinculacion() {
  if (WiFi.status() != WL_CONNECTED) return;

  String cleanHost = apiHost;
  cleanHost.replace("http://", "");
  cleanHost.replace("https://", "");
  bool isSSL = (apiPort == 443 || apiHost.startsWith("https://"));

  String protocol = isSSL ? "https://" : "http://";
  String url = protocol + cleanHost;
  if (apiPort != 80 && apiPort != 443) {
    url += ":" + String(apiPort);
  }
  url += "/api/v1/access/check-pairing/" + deviceId;

  HTTPClient http;
  WiFiClientSecure secureClient;
  bool beginOk = false;

  if (isSSL) {
    secureClient.setInsecure();
    beginOk = http.begin(secureClient, url);
  } else {
    beginOk = http.begin(url);
  }

  if (beginOk) {
    int code = http.GET();
    if (code == 200) {
      StaticJsonDocument<200> doc;
      if (!deserializeJson(doc, http.getString())) {
        dispositivoVinculado = doc["vinculado"] | false;
        mostrarPantallaIdle();
      }
    }
    http.end();
  }
}

// ============================================================
// CONEXIÓN WEBSOCKETS (WS HTTP O WSS HTTPS)
// ============================================================
void initWebSockets() {
  String wsUrl = "/ws?type=device&deviceId=" + deviceId;

  String cleanHost = apiHost;
  cleanHost.replace("http://", "");
  cleanHost.replace("https://", "");

  bool isSSL = (apiPort == 443 || apiHost.startsWith("https://"));

  if (isSSL) {
    webSocket.beginSSL(cleanHost.c_str(), apiPort, wsUrl.c_str());
  } else {
    webSocket.begin(cleanHost.c_str(), apiPort, wsUrl.c_str());
  }

  webSocket.onEvent([](WStype_t type, uint8_t * payload, size_t length) {
    switch (type) {
      case WStype_CONNECTED:
        Serial.println("[WS] WebSocket Conectado al Backend!");
        // Al reconectar se reenvía la cola persistente; los event_id evitan duplicados.
        envioColaEnCurso = false;
        vaciarColaEventosOffline();
        break;
      case WStype_TEXT: {
        DynamicJsonDocument doc(4096);
        if (!deserializeJson(doc, payload)) {
          const char* eventName = doc["event"];
          const char* command   = doc["command"];
          const char* action    = doc["action"];

          if (eventName && strcmp(eventName, "paired") == 0) {
            Serial.println("[WS-EVENT] ¡Dispositivo vinculado con éxito por el usuario!");
            dispositivoVinculado = true;
            mostrarPantallaIdle();
          } else if ((command && (strcasecmp(command, "UNLOCK") == 0)) ||
                     (action  && (strcasecmp(action,  "UNLOCK") == 0)) ||
                     (eventName && (strcasecmp(eventName, "UNLOCK") == 0))) {
            Serial.println("[WS-CMD] ¡Orden de apertura remota recibida!");
            mostrarPantallaBienvenido("Acceso Web");
            abrirCerradura();
          } else if (eventName && strcmp(eventName, "force_full_sync") == 0) {
            Serial.println("[WS-SYNC] Servidor requirió sincronización completa. Descargando permisos...");
            syncOfflineCredentials();
          } else if (eventName && strcmp(eventName, "sync_delta") == 0) {
            const char* deltaAction = doc["action"];
            JsonObject data = doc["data"];
            const char* uidHex = data["uid_hex"] | data["uid"];
            const char* nombre = data["nombre"] | data["usuario"];

            Serial.printf("[WS-DELTA] Actualización en tiempo real: %s (UID: %s)\n", deltaAction ? deltaAction : "NONE", uidHex ? uidHex : "NONE");

            if (deltaAction && (strcmp(deltaAction, "CARD_REVOKED") == 0 || strcmp(deltaAction, "DELETE_PERMISSION") == 0)) {
              if (uidHex) {
                eliminarDeCacheLocal(String(uidHex));
              }
            } else if (deltaAction && (strcmp(deltaAction, "CARD_LINKED") == 0 || strcmp(deltaAction, "ADD_PERMISSION") == 0 || strcmp(deltaAction, "UPDATE_PERMISSION") == 0)) {
              if (uidHex) {
                actualizarCacheLocal(String(uidHex), true, nombre ? String(nombre) : "Usuario");
              }
            }
          } else if (eventName && strcmp(eventName, "offline_events_ack") == 0) {
            JsonArray eventIds = doc["event_ids"].as<JsonArray>();
            confirmarColaEventos(eventIds);
          } else if (eventName && strcmp(eventName, "connected") == 0) {
            // Sincroniza el reloj con el backend para conservar la hora real de los eventos.
            uint64_t serverEpoch = doc["server_time_epoch"] | 0ULL;
            if (serverEpoch > 1700000000ULL) {
              struct timeval tv;
              tv.tv_sec = (time_t)serverEpoch;
              tv.tv_usec = 0;
              settimeofday(&tv, nullptr);
              Serial.println("[TIME] Reloj sincronizado con el servidor.");
            }
          }
        }
        break;
      }
      default:
        break;
    }
  });
  webSocket.setReconnectInterval(1000);
}

// ============================================================
// CONEXIÓN WIFI NORMAL
// ============================================================
bool conectarWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());

  Serial.print("[WIFI] Conectando a "); Serial.println(wifiSsid);
  mostrarMensaje("Conectando WiFi", wifiSsid);

  unsigned long inicio = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - inicio < TIMEOUT_WIFI_MS) {
    delay(300);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Conectado. IP: ");
    Serial.println(WiFi.localIP());
    return true;
  }

  Serial.println("[WIFI] No se pudo conectar.");
  return false;
}

// ============================================================
// CACHÉ OFFLINE Y COLA DE EVENTOS
// ============================================================
void encolarEventoOffline(const String& uid, const String& evento, const String& razon) {
  if (numEventosOffline < MAX_OFFLINE_EVENTS) {
    colaEventos[numEventosOffline].uid = uid;
    colaEventos[numEventosOffline].evento = evento;
    colaEventos[numEventosOffline].razon = razon;
    colaEventos[numEventosOffline].timestamp = millis();
    numEventosOffline++;
  } else {
    // Si la cola está llena, descartar el más antiguo (FIFO circular)
    for (int i = 0; i < MAX_OFFLINE_EVENTS - 1; i++) {
      colaEventos[i] = colaEventos[i + 1];
    }
    colaEventos[MAX_OFFLINE_EVENTS - 1].uid = uid;
    colaEventos[MAX_OFFLINE_EVENTS - 1].evento = evento;
    colaEventos[MAX_OFFLINE_EVENTS - 1].razon = razon;
    colaEventos[MAX_OFFLINE_EVENTS - 1].timestamp = millis();
  }
  Serial.printf("[OFFLINE-QUEUE] Evento registrado en cola local (%d pendientes): %s %s\n", numEventosOffline, uid.c_str(), evento.c_str());
}

void vaciarColaEventosOffline() {
  if (numEventosOffline == 0) return;
  if (!webSocket.isConnected()) return;

  Serial.printf("[OFFLINE-QUEUE] Vaciando %d eventos pendientes hacia el servidor...\n", numEventosOffline);

  DynamicJsonDocument doc(3072);
  doc["event"] = "offline_events_batch";
  JsonArray eventsArr = doc.createNestedArray("events");

  for (int i = 0; i < numEventosOffline; i++) {
    JsonObject evObj = eventsArr.createNestedObject();
    evObj["uid_hex"] = colaEventos[i].uid;
    evObj["evento"] = colaEventos[i].evento;
    evObj["razon"] = colaEventos[i].razon;
    evObj["permitido"] = (colaEventos[i].evento.indexOf("PERMITIDO") >= 0);
  }

  String payload;
  serializeJson(doc, payload);
  webSocket.sendTXT(payload);
  Serial.println("[OFFLINE-QUEUE] Lote enviado exitosamente vía WebSocket.");
  numEventosOffline = 0;
}

void eliminarDeCacheLocal(const String& uid) {
  String cleanUid = uid;
  cleanUid.toUpperCase();
  String keyVal = cleanUid.substring(0, 14);
  String keyNom = "n_" + cleanUid.substring(0, 12);
  cachePrefs.remove(keyVal.c_str());
  cachePrefs.remove(keyNom.c_str());
  Serial.println("[NVS] Credencial revocada/eliminada de caché: " + cleanUid);
}

void actualizarCacheLocal(const String& uid, bool permitido, const String& nombreUsuario) {
  String cleanUid = uid;
  cleanUid.toUpperCase();
  String keyVal = cleanUid.substring(0, 14);
  String keyNom = "n_" + cleanUid.substring(0, 12);
  cachePrefs.putBool(keyVal.c_str(), permitido);
  if (nombreUsuario != "") {
    cachePrefs.putString(keyNom.c_str(), nombreUsuario);
  }
}

bool consultarCacheLocal(const String& uid, String& nombreUsuario) {
  String cleanUid = uid;
  cleanUid.toUpperCase();
  String keyVal = cleanUid.substring(0, 14);
  String keyNom = "n_" + cleanUid.substring(0, 12);
  bool permitido = cachePrefs.getBool(keyVal.c_str(), false);
  nombreUsuario = cachePrefs.getString(keyNom.c_str(), "Usuario");
  return permitido;
}

void syncOfflineCredentials() {
  if (WiFi.status() != WL_CONNECTED) return;

  String cleanHost = apiHost;
  cleanHost.replace("http://", "");
  cleanHost.replace("https://", "");
  bool isSSL = (apiPort == 443 || apiHost.startsWith("https://"));

  String protocol = isSSL ? "https://" : "http://";
  String url = protocol + cleanHost;
  if (apiPort != 80 && apiPort != 443) {
    url += ":" + String(apiPort);
  }
  url += "/api/v1/access/offline-sync?device_id=" + deviceId;

  HTTPClient http;
  WiFiClientSecure secureClient;
  bool beginOk = false;

  if (isSSL) {
    secureClient.setInsecure();
    beginOk = http.begin(secureClient, url);
  } else {
    beginOk = http.begin(url);
  }

  if (beginOk) {
    int code = http.GET();
    if (code == 200) {
      DynamicJsonDocument doc(4096);
      if (!deserializeJson(doc, http.getString())) {
        JsonArray creds = doc["credenciales_autorizadas"];
        for (JsonObject c : creds) {
          const char* uid = c["uid_hex"];
          const char* nom = c["nombre"];
          if (uid) {
            actualizarCacheLocal(String(uid), true, nom ? String(nom) : "Usuario");
          }
        }
        Serial.printf("[SYNC] Credenciales descargadas y guardadas en NVS: %d tarjetas activas.\n", creds.size());
      }
    }
    http.end();
  }
}

// ============================================================
// VALIDACIÓN EN LÍNEA CONTRA LA API (REST HTTP / HTTPS)
// ============================================================
bool validarConAPI(const String& uid, bool& accessGranted, String& nombreUsuario) {
  if (WiFi.status() != WL_CONNECTED) return false;

  String cleanHost = apiHost;
  cleanHost.replace("http://", "");
  cleanHost.replace("https://", "");
  bool isSSL = (apiPort == 443 || apiHost.startsWith("https://"));

  String protocol = isSSL ? "https://" : "http://";
  String url = protocol + cleanHost;
  if (apiPort != 80 && apiPort != 443) {
    url += ":" + String(apiPort);
  }
  url += API_VALIDATE_URI;

  HTTPClient http;
  WiFiClientSecure secureClient;
  bool beginOk = false;

  if (isSSL) {
    secureClient.setInsecure();
    beginOk = http.begin(secureClient, url);
  } else {
    beginOk = http.begin(url);
  }

  if (!beginOk) {
    Serial.println("[API] No se pudo iniciar la conexión HTTP/HTTPS.");
    return false;
  }

  http.addHeader("Content-Type", "application/json");
  http.setTimeout(5000);

  StaticJsonDocument<200> reqDoc;
  reqDoc["device_id"] = deviceId;
  reqDoc["uid_hex"]   = uid;
  String body;
  serializeJson(reqDoc, body);

  int codigo = http.POST(body);

  if (codigo == 200) {
    String respuesta = http.getString();
    StaticJsonDocument<384> resDoc;
    DeserializationError err = deserializeJson(resDoc, respuesta);
    http.end();

    if (err) {
      Serial.println("[API] Respuesta JSON inválida.");
      return false;
    }

    accessGranted = resDoc["access_granted"] | false;
    const char* nom = resDoc["nombre"] | "";
    nombreUsuario = String(nom);

    actualizarCacheLocal(uid, accessGranted, nombreUsuario);
    return true;
  }

  Serial.printf("[API] Error HTTP: %d\n", codigo);
  http.end();
  return false;
}

// ============================================================
// ACTUADOR (DOS RELES & INDICADORES)
// ============================================================
// Los módulos de relé son activos en LOW: HIGH apagado y LOW activado.
// El relé 1 aplica el pulso de apertura; el relé 2 aplica el pulso de cierre.
// Cada bobina recibe solo 500 ms; la puerta permanece abierta 10 s entre ambos pulsos.
void abrirCerradura() {
  digitalWrite(RELAY_1_PIN, HIGH);
  digitalWrite(RELAY_2_PIN, HIGH);

  Serial.println("[LOCK] Abriendo cerradura...");
  digitalWrite(RELAY_1_PIN, LOW);
  delay(TIEMPO_PULSO);
  digitalWrite(RELAY_1_PIN, HIGH);

  digitalWrite(LED_GREEN_PIN, HIGH);
  digitalWrite(LED_RED_PIN, LOW);
  tone(BUZZER_PIN, 2000, 150);
  cerraduraAbierta = true;
  tiempoActivacion = millis();
}

void cerrarCerradura() {
  if (!cerraduraAbierta) return;

  digitalWrite(RELAY_1_PIN, HIGH);
  Serial.println("[LOCK] Cerrando cerradura...");
  digitalWrite(RELAY_2_PIN, LOW);
  delay(TIEMPO_PULSO);
  digitalWrite(RELAY_2_PIN, HIGH);

  digitalWrite(LED_GREEN_PIN, LOW);
  cerraduraAbierta = false;
}

void revisarTemporizadorCerradura() {
  if (cerraduraAbierta && (millis() - tiempoActivacion >= DURACION_APERTURA_MS)) {
    cerrarCerradura();
    mostrarPantallaIdle();
  }
}

// ============================================================
// LECTURA RFID Y FLUJO PRINCIPAL (LOCAL-FIRST ULTRA-RÁPIDO)
// ============================================================
String leerUID() {
  String uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(rfid.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();
  return uid;
}

void procesarTarjeta() {
  String uid = leerUID();
  Serial.println("[RFID] UID escaneado: " + uid);

  // Notificación instantánea vía WebSocket para telemetría / enrolamiento
  if (webSocket.isConnected()) {
    String scanMsg = "{\"event\":\"card_scanned\",\"data\":{\"deviceId\":\"" + deviceId + "\",\"uid_hex\":\"" + uid + "\"}}";
    webSocket.sendTXT(scanMsg);
  }

  // 1. Verificación Local-First en memoria segura NVS (< 5 ms de latencia)
  String nombreUsuario = "";
  bool accessGranted = consultarCacheLocal(uid, nombreUsuario);

  if (accessGranted) {
    // Apertura Inmediata: feedback en milisegundos sin depender de la red
    Serial.println("[ACCESO] Concedido por NVS local. Apertura inmediata (<5ms).");
    mostrarPantallaBienvenido(nombreUsuario);
    abrirCerradura();

    // La apertura ya se ejecutó localmente. Persistimos y enviamos la auditoría
    // después del pulso, sin esperar respuesta del servidor.
    const char* eventoLocal = webSocket.isConnected() ? "PERMITIDO" : "OFFLINE_PERMITIDO";
    encolarEventoOffline(uid, eventoLocal, "Validado en memoria segura NVS");
    vaciarColaEventosOffline();
  } else {
    // 2. Si no está en caché local pero hay WiFi, fallback a API REST
    bool onlineValidated = false;
    if (WiFi.status() == WL_CONNECTED) {
      Serial.println("[ACCESO] UID desconocido en NVS. Verificando con API REST en tiempo real...");
      onlineValidated = validarConAPI(uid, accessGranted, nombreUsuario);
    }

    if (onlineValidated && accessGranted) {
      Serial.println("[ACCESO] Concedido por API REST. Abriendo cerradura...");
      mostrarPantallaBienvenido(nombreUsuario);
      abrirCerradura();
    } else {
      Serial.println("[ACCESO] Denegado.");
      digitalWrite(LED_RED_PIN, HIGH);
      tone(BUZZER_PIN, 500, 300);
      mostrarPantallaDenegado();

      // Si el REST sí respondió, ya guardó la denegación. Si no respondió,
      // guardamos el evento en NVS y lo enviamos por WebSocket sin bloquear el lector.
      if (!onlineValidated) {
        const char* eventoDenegado = webSocket.isConnected() ? "DENEGADO" : "OFFLINE_DENEGADO";
        encolarEventoOffline(uid, eventoDenegado, "Tarjeta no autorizada o servidor no disponible");
        vaciarColaEventosOffline();
      }

      delay(300);
      digitalWrite(LED_RED_PIN, LOW);
    }
  }

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
}

// ============================================================
// SETUP / LOOP
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(300);

  // Inicializar LEDs y Buzzer
  pinMode(LED_GREEN_PIN, OUTPUT);
  pinMode(LED_RED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(LED_GREEN_PIN, LOW);
  digitalWrite(LED_RED_PIN, LOW);

  // Inicialización I2C y OLED SSD1327 en PINES ORIGINALES 21/22
  Wire.begin(OLED_SDA, OLED_SCL);
  if (!display.begin(0x3D)) {
    if (!display.begin(0x3C)) {
      Serial.println("[OLED] No se detectó el display.");
    }
  }
  mostrarMensaje("Iniciando...", "OpenIoTCore");

  // Inicialización SPI y MFRC522 en PINES ORIGINALES 18/19/23/5/4
  SPI.begin(RFID_SCK, RFID_MISO, RFID_MOSI, RFID_SS);
  rfid.PCD_Init();

  // Inicialización de los dos relés de cerradura (activos en LOW).
  // HIGH los mantiene apagados durante el arranque.
  pinMode(RELAY_1_PIN, OUTPUT);
  pinMode(RELAY_2_PIN, OUTPUT);
  digitalWrite(RELAY_1_PIN, HIGH);
  digitalWrite(RELAY_2_PIN, HIGH);

  cfgPrefs.begin("cfg", false);
  cachePrefs.begin("access_cache", false);
  eventQueuePrefs.begin("event_queue", false);
  cargarColaEventosPersistida();

  bool configurado = cfgPrefs.getBool("configured", false);
  // Compatibilidad: conserva el ID histórico ya registrado en NVS.
  // En equipos nuevos, genera un identificador estable derivado de la MAC.
  deviceId = cfgPrefs.getString("device_id", "");
  if (deviceId.length() == 0) {
    deviceId = "ESP32-" + WiFi.macAddress();
    deviceId.replace(":", "");
    cfgPrefs.putString("device_id", deviceId);
  }

  apiHost  = cfgPrefs.getString("host", "api.openiotcore.org");
  apiPort  = cfgPrefs.getInt("port", 443);

  if (!configurado) {
    iniciarPortalCautivo();
    return;
  }

  wifiSsid = cfgPrefs.getString("ssid", "");
  wifiPass = cfgPrefs.getString("pass", "");

  if (!conectarWifi()) {
    iniciarPortalCautivo();
    return;
  }

  initWebSockets();
  syncOfflineCredentials();
  anunciarCodigoVinculacion();
  verificarEstadoVinculacion();

  Serial.println("[SYSTEM] Dispositivo listo. Device ID: " + deviceId);
}

void loop() {
  if (modoAP) {
    dnsServer.processNextRequest();
    webServer.handleClient();
    return;
  }

  webSocket.loop();
  revisarTemporizadorCerradura();

  // Si hay eventos acumulados en la cola offline y el socket está activo, sincronizarlos
  if (numEventosOffline > 0 && webSocket.isConnected()) {
    vaciarColaEventosOffline();
  }

  // Expiración del código de 1 hora
  if (!dispositivoVinculado && pairingCodeGeneratedAt > 0 && (millis() - pairingCodeGeneratedAt > 3600000)) {
    Serial.println("[PAIRING] El código de 1 hora ha expirado. Re-anunciando nuevo código...");
    anunciarCodigoVinculacion();
    verificarEstadoVinculacion();
  }

  if (millis() - lastHeartbeat > 30000) {
    lastHeartbeat = millis();
    if (webSocket.isConnected()) {
      webSocket.sendTXT("{\"event\":\"heartbeat\"}");
    }
  }

  if (millis() - lastOfflineSync > 300000) {
    lastOfflineSync = millis();
    syncOfflineCredentials();
  }

  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) {
    delay(10);
    return;
  }

  procesarTarjeta();
  delay(300);
}
