# EcoSort AIoT — Smart Waste Sorting System

![EcoSort AIoT System Architecture](./ecosort_system_architecture.jpg)

**EcoSort AIoT** is a real-time smart waste classification and sorting system combining a browser-based **TensorFlow.js (`96×96` ROI)** vision client, **HiveMQ Cloud MQTT**, and an **ESP32** smart bin with servo flap actuation and dual ultrasonic fullness monitoring.

## Project Structure

- `ecosort-ui/` — Static web dashboard (`index.html`, `styles.css`, `app.js`, and exported `96×96` TF.js GraphModel in `ecosort-ui/model/`):
  - **Scanner Mode:** Live `96×96` square ROI classification (`background`, `non_recyclable`, `recyclable`), confidence (`>= 0.75`) & margin (`>= 0.20`) gating, **2.0s continuous detection hold**, live ESP HUD overlay, Manual Sort controls, and passive full-bin Web Audio + OS notifications.
  - **Dataset Mode:** `224×224` JPEG sample capture and browser ZIP export (`<label>/<label>_<n>.jpg`).
- `Arduino/Arduino.ino` — ESP32 firmware subscribing to sort commands, driving the flap servo (`GPIO 18`, **3.0s open hold** before returning to `90°` neutral), and monitoring Bin 1 (`GPIO 25/34`) & Bin 2 (`GPIO 26/35`) fullness (`< 5 cm` = FULL).
- `generate_bg_dataset.py` — Helper script for background dataset preparation.

## MQTT Topics (`broker.hivemq.com`)

| Direction | Protocol / Port | Topic | Payloads |
| :--- | :--- | :--- | :--- |
| Web UI → ESP32 | `WSS :8884` → `TCP :1883` | `ecosort/iligan-group1/sort` | `RECYCLABLE`, `NON_RECYCLABLE` |
| ESP32 → Web UI | `TCP :1883` → `WSS :8884` | `ecosort/iligan-group1/status` | `BIN1_OK`, `BIN1_FULL`, `BIN1_ALERT`, `BIN2_OK`, `BIN2_FULL`, `BIN2_ALERT` |

## Running the Web UI Locally

Serve `ecosort-ui/` over HTTP on port `5500` (e.g. VS Code Live Server or Python):

```powershell
python -m http.server 5500 --directory ecosort-ui
```

Then open `http://localhost:5500/` in your browser.
