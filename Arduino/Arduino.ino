#include <WiFi.h>
#include <PubSubClient.h>
#include <ESP32Servo.h>

// Wi-Fi Credentials
const char* WIFI_SSID = "CCS-hyFlex";
const char* WIFI_PASS = "@ccshyfl3x25!";

// MQTT Broker & EcoSort Topics
const char* MQTT_SERVER  = "broker.hivemq.com";
const int   MQTT_PORT    = 1883;
const char* TOPIC_SORT   = "ecosort/iligan-group1/sort";
const char* TOPIC_STATUS = "ecosort/iligan-group1/status";

// Hardware Pins (No buzzer)
const int SERVO_PIN = 18;
const int TRIG1 = 25, ECHO1 = 34; // Bin 1 (Recyclable)
const int TRIG2 = 26, ECHO2 = 35; // Bin 2 (Non-Recyclable)

// Servo Angles & Timing (ms)
const int SERVO_NEUTRAL    = 90;
const int SERVO_RECYCLABLE = 145;
const int SERVO_NON_REC    = 30;
const unsigned long SERVO_HOLD_MS = 3000; // Minimum 3.0s open/hold before closing to neutral

// Bin Fullness Threshold (< 5 cm = FULL)
const long BIN_FULL_MAX_CM = 5;
const unsigned long SENSOR_INTERVAL_MS = 1000;
const unsigned long MQTT_RETRY_MS    = 2000;

WiFiClient espClient;
PubSubClient mqtt(espClient);
Servo sorterServo;

unsigned long servoOpenedAt = 0;
bool servoActive = false;
String activeSortLabel = "";
int currentServoDeg = SERVO_NEUTRAL;

unsigned long lastSensorCheck = 0;
unsigned long lastMqttAttempt = 0;

bool bin1AlertSent = false;
bool bin2AlertSent = false;

void rotateServoTo(int targetDeg, const char* phaseLabel) {
  int previousDeg = currentServoDeg;
  sorterServo.write(targetDeg);
  currentServoDeg = targetDeg;
  Serial.printf("[SERVO ROTATE] %s: %d deg -> %d deg (GPIO %d)\n",
                phaseLabel, previousDeg, targetDeg, SERVO_PIN);
}

void setServoNeutral() {
  bool wasActive = servoActive;
  rotateServoTo(SERVO_NEUTRAL, "CLOSING / RETURN TO NEUTRAL");
  servoActive = false;
  if (wasActive) {
    Serial.printf("[CONFIRMED] %s -> 3000ms hold finished -> Servo rotated back to %d deg\n",
                  activeSortLabel.c_str(), SERVO_NEUTRAL);
    activeSortLabel = "";
  }
}

void startServoSort(const String& label, int targetDeg) {
  activeSortLabel = label;
  servoOpenedAt = millis();
  servoActive = true;
  Serial.printf("[CONFIRMED] %s -> Servo should be rotating to %d deg now (holding >= %lu ms)\n",
                label.c_str(), targetDeg, SERVO_HOLD_MS);
  rotateServoTo(targetDeg, "OPEN / SORT");
}

void handleSortCommand(String cmd) {
  cmd.trim();
  cmd.toUpperCase();
  cmd.replace('-', '_');

  if (cmd == "BACKGROUND" || cmd.length() == 0) {
    return;
  }

  if (servoActive) {
    unsigned long elapsed = millis() - servoOpenedAt;
    Serial.printf("[SERVO BUSY] Holding %s at %d deg (%lu / %lu ms) -> Ignored '%s'\n",
                  activeSortLabel.c_str(), currentServoDeg, elapsed, SERVO_HOLD_MS, cmd.c_str());
    return;
  }

  if (cmd == "RECYCLABLE") {
    startServoSort("RECYCLABLE", SERVO_RECYCLABLE);
  } else if (cmd == "NON_RECYCLABLE") {
    startServoSort("NON_RECYCLABLE", SERVO_NON_REC);
  } else {
    Serial.println("[IGNORED] Unknown sort payload: " + cmd);
  }
}

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg = "";
  for (unsigned int i = 0; i < length; i++) {
    msg += (char)payload[i];
  }

  if (String(topic) == TOPIC_SORT) {
    Serial.println("[MQTT RX] " + String(topic) + " => " + msg);
    handleSortCommand(msg);
  }
}

long readSingleCm(int trigPin, int echoPin) {
  unsigned long waitLowStart = micros();
  while (digitalRead(echoPin) == HIGH) {
    if (micros() - waitLowStart > 2000) break;
  }

  digitalWrite(trigPin, LOW);
  delayMicroseconds(5);
  digitalWrite(trigPin, HIGH);
  delayMicroseconds(10);
  digitalWrite(trigPin, LOW);

  long duration = pulseIn(echoPin, HIGH, 50000);
  if (duration <= 0) return -1;

  long cm = (duration * 0.0343) / 2;
  if (cm < 1 || cm > 400) return -1;
  return cm;
}

long readPreciseDistanceCm(int trigPin, int echoPin) {
  const int SAMPLES = 3;
  long valid[SAMPLES];
  int count = 0;

  for (int i = 0; i < SAMPLES; i++) {
    long d = readSingleCm(trigPin, echoPin);
    if (d > 0) {
      valid[count++] = d;
    }
    delay(15);
  }

  if (count == 0) return -1;

  for (int i = 0; i < count - 1; i++) {
    for (int j = i + 1; j < count; j++) {
      if (valid[j] < valid[i]) {
        long temp = valid[i];
        valid[i] = valid[j];
        valid[j] = temp;
      }
    }
  }

  return valid[count / 2];
}

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("Connecting to Wi-Fi");
  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - startAttempt < 10000) {
    delay(500);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWi-Fi connected! IP: " + WiFi.localIP().toString());
  } else {
    Serial.println("\nWi-Fi retry pending...");
  }
}

void serviceMQTT() {
  if (mqtt.connected()) {
    mqtt.loop();
    return;
  }

  if (millis() - lastMqttAttempt < MQTT_RETRY_MS) return;
  lastMqttAttempt = millis();

  String clientId = "ecosort-esp32-" + String(random(0xFFFF), HEX);
  Serial.print("Connecting to MQTT...");
  if (mqtt.connect(clientId.c_str())) {
    Serial.println("connected!");
    mqtt.subscribe(TOPIC_SORT);
    Serial.println("Subscribed to: " + String(TOPIC_SORT));
  } else {
    Serial.printf("failed (rc=%d)\n", mqtt.state());
  }
}

void checkBin(
  const char* binName,
  long distCm,
  const char* fullStatusMsg,
  const char* okStatusMsg,
  const char* alertMsg,
  bool &alertSent
) {
  if (distCm <= 0) {
    Serial.printf("%s timeout/no echo (distCm <= 0)\n", binName);
    return;
  }

  if (distCm < BIN_FULL_MAX_CM) {
    if (mqtt.connected()) mqtt.publish(TOPIC_STATUS, fullStatusMsg);
    if (!alertSent) {
      if (mqtt.connected()) mqtt.publish(TOPIC_STATUS, alertMsg);
      alertSent = true;
      Serial.printf("%s FULL (%ld cm < %ld cm) -> One-time alert sent (%s)\n",
                    binName, distCm, BIN_FULL_MAX_CM, alertMsg);
    }
  } else {
    if (mqtt.connected()) mqtt.publish(TOPIC_STATUS, okStatusMsg);
    if (alertSent) {
      alertSent = false;
      Serial.printf("%s unfull (%ld cm >= %ld cm) -> Alert reset\n",
                    binName, distCm, BIN_FULL_MAX_CM);
    }
  }
}

void publishBinStatuses() {
  long d1 = readPreciseDistanceCm(TRIG1, ECHO1);
  delay(30);
  long d2 = readPreciseDistanceCm(TRIG2, ECHO2);

  checkBin("Bin 1", d1, "BIN1_FULL", "BIN1_OK", "BIN1_ALERT", bin1AlertSent);
  checkBin("Bin 2", d2, "BIN2_FULL", "BIN2_OK", "BIN2_ALERT", bin2AlertSent);
}

void setup() {
  Serial.begin(115200);
  delay(200);

  pinMode(TRIG1, OUTPUT);
  pinMode(ECHO1, INPUT);
  pinMode(TRIG2, OUTPUT);
  pinMode(ECHO2, INPUT);

  sorterServo.setPeriodHertz(50);
  sorterServo.attach(SERVO_PIN, 500, 2500);
  rotateServoTo(SERVO_NEUTRAL, "STARTUP INIT");

  connectWiFi();
  mqtt.setServer(MQTT_SERVER, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  serviceMQTT();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }
  serviceMQTT();

  if (servoActive && (millis() - servoOpenedAt >= SERVO_HOLD_MS)) {
    setServoNeutral();
  }

  if (!servoActive && (millis() - lastSensorCheck >= SENSOR_INTERVAL_MS)) {
    lastSensorCheck = millis();
    publishBinStatuses();
  }
}