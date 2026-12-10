# NetPulse Dashboard

A portable, dark-mode desktop dashboard for continuous **Live TCP Ping Monitoring** (real-time latency chart + packet loss stats) and browser-controlled **k6 Stress Testing** with dynamic Virtual User (VU) ramp stages and live terminal output.

---

## Use on Any Windows PC (Zero-Setup `.exe`)

### Option A — 1-Click Download Only `NetPulse.exe`
1. Direct download: **[Download NetPulse.exe (v1.0.0)](https://github.com/Sajidhossen7/netpulse-dashboard/releases/latest/download/NetPulse.exe)** *(or click [`NetPulse.exe`](./NetPulse.exe) -> **Download raw file**)*.
2. **Double-click `NetPulse.exe`** — the backend starts silently (no black console window) and the dark-mode GUI opens directly.

### Option B — Download Repository as ZIP
1. Click **Code** -> **Download ZIP**.
2. Extract the ZIP folder.
3. **Double-click `NetPulse.exe`** inside the extracted folder.

> **Note for k6 Stress Tests on a New PC:**
> - **Live TCP Ping Monitor** works immediately with **zero** extra installs (even offline — Chart.js & Socket.IO are bundled inside `NetPulse.exe`).
> - To run **k6 Stress Tests** on a brand-new PC, install `k6` once:
>   ```powershell
>   winget install k6
>   ```
>   *(Or copy `k6.exe` into the same folder as `NetPulse.exe` for 100% portable use.)*

---

## Features

- **Silent Standalone Desktop App (`NetPulse.exe`):** No black terminal window, direct Edge/Chrome App-Mode GUI window, auto-port fallback, single-instance protection, and automatic clean shutdown when you close the GUI window.
- **Live TCP Ping Monitor:** Real-time `net.Socket` ping (Host + Port + configurable interval >= 300ms), Current/Avg/Max/Packet Loss live metrics, rolling 40-point Chart.js graph, and color-coded log.
- **k6 Stress Test Controller:** Dynamic `ramping-vus` stages editor (`+ Add Stage` / remove), configurable Start VUs, Sleep, Timeout, CPU/RAM-saving `discardResponseBodies`, live ANSI-cleaned terminal stream, and instant process-tree Stop.

---

## Run From Source (Developers)

Prerequisites: **Node.js v18+** and **k6** (`winget install k6` on Windows, `brew install k6` on macOS).

```bash
git clone https://github.com/Sajidhossen7/netpulse-dashboard.git
cd netpulse-dashboard
npm install
npm start
```

## Rebuild `NetPulse.exe` After Code Changes

```bash
npm install
npm run build-exe
```

This compiles the Node.js runtime, server, `public/` UI, local Chart.js, and Socket.IO client into `NetPulse.exe` and patches it to Windows GUI mode (no console window).
