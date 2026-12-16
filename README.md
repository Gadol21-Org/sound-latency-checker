# Sound Latency Checker

A lightweight two-party Web Audio tool for measuring real **mouth-to-ear round-trip latency** ($L_{\text{RTT}}$) and **estimated directional latency** (`1 → 2` and `2 → 1`) across any external calling app (WhatsApp, Zoom, MiroTalk, SonoBus, etc.).

Audio travels exclusively through the calling app under test (acoustically or via virtual audio cable). The Node.js server only serves the static frontend and relays lightweight JSON control messages over WebSocket.

## How It Works

1. **Local Self-Calibration ($C_1$, $C_2$):** Each browser fires 5 short Chirp A sweeps (`500 → 2500 Hz`, 120 ms) through its own speaker into its own mic with the calling app muted/idle, verifying `median ± spread`.
2. **Sample-Accurate Acoustic Ping-Pong:**
   - User 1 plays **Chirp A** (`500 → 2500 Hz`) at sample index $S_1$.
   - User 2 detects Chirp A at $R_2$, waits a fixed sample offset $D_2 = (S_2 - R_2) / f_{s2}$, and replies with **Chirp B** (`2500 → 500 Hz`) at $S_2$.
   - User 1 detects Chirp B at $R_1$.
   - Exact round-trip call latency:
     $$L_{\text{RTT}} = \frac{R_1 - S_1}{f_{s1}} - C_1 - C_2 - D_2$$
3. **One-Way Directional Estimates:** Before each test run, 30 WebSocket NTP-style `clock_ping`/`clock_pong` exchanges estimate clock offset using the lowest-RTT samples, enabling approximate `1 → 2` and `2 → 1` latency estimates normalized to exact $L_{\text{RTT}}$.

## Quick Start

```bash
npm install
npm start
```

Open in your browser:
- Launcher: `http://localhost:3000/`
- User 1 (Initiator): `http://localhost:3000/user1?room=studio-1`
- User 2 (Responder): `http://localhost:3000/user2?room=studio-1`

> **HTTPS Requirement for Remote Devices:** Browsers restrict `navigator.mediaDevices.getUserMedia()` to `https://` origins (or `http://localhost`). When running across two remote machines, serve behind a TLS reverse proxy (Caddy, Nginx, Cloudflare Tunnel) or pass TLS certificates:
> ```bash
> TLS_CERT=/path/to/cert.pem TLS_KEY=/path/to/key.pem PORT=3443 npm start
> ```

## Testing

Run the full automated unit, server, and two-party acoustic simulation suite:

```bash
npm test
```

## Architecture

- [`server.js`](server.js): Node HTTP/HTTPS static server (`/`, `/user1`, `/user2`, `/health`) + `ws` room relay (`/ws?room=<id>&role=1|2`).
- [`public/js/audio-worklet.js`](public/js/audio-worklet.js): Persistent full-duplex `AudioWorkletProcessor` tracking monotonic sample index.
- [`public/js/dsp.js`](public/js/dsp.js): Hann-windowed analytic chirp generator, optional speech-band VAD warm-up, 4× decimated quadrature matched filter + full-rate parabolic peak refinement.
- [`public/js/detector-worker.js`](public/js/detector-worker.js): Off-thread Web Worker running `ChirpDetector`.
- [`public/js/clock-sync.js`](public/js/clock-sync.js): NTP-style WebSocket clock offset estimator.
- [`public/js/stats.js`](public/js/stats.js): Exact RTT math, percentiles/IQR/std dev, post-test drift checks, and JSON/CSV export.
- [`public/js/app.js`](public/js/app.js): Persistent Web Audio pipeline, state machine, live canvas oscilloscope, and run history.
