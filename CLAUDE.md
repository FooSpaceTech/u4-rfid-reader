# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Node.js SDK for controlling UHF RFID readers over serial (UART), implementing the **UHF Application Layer Communication Protocol v2.12** (spec: `UHF Application Layer Communication Protocolv2.12_EN.docx`).

## Commands

```bash
npm start          # Run the demo script (main.js) against a physical device
node main.js       # Same as above
```

No build step, no linter, no test framework — plain CommonJS.

## Architecture

### Core files

- **`src/rfid-sdk.js`** — `RFIDReader extends EventEmitter`. All logic lives here: serial I/O, frame building/parsing, command dispatch, full public API.
- **`src/constants.js`** — Protocol constants: `FRAME_HEADER`, `FRAME_TRAILER`, `CMD` map (all hex command codes), `RESPONSE_STATUS`, `GEN2_SESSION`/`GEN2_TARGET`.
- **`main.js`** — Demo script only (not a library consumer entry point).

### Wire format

```
[0xC8 0x8C] [Length 2B BE] [CMD 1B] [Data NB] [BCC 1B] [0x0D 0x0A]
```

BCC = XOR of bytes from `Length[0]` through end of Data (excludes Header and Trailer).

### Request/response flow

All commands except continuous inventory use a promise-based pending map:

1. `_sendCommand(cmd, data, expectedRespCmd, timeout)` builds and writes the frame, then registers `{resolve, reject, timer}` in `this._pendingCommands` keyed by the expected response CMD byte.
2. Incoming bytes accumulate in `this._rxBuffer` via `_onData()`.
3. `_parseBuffer()` scans for the header, validates length and BCC, then calls `_handleFrame()`.
4. `_handleFrame()` resolves the matching pending promise, or calls `this._inventoryCallback` for continuous inventory responses (`CMD 0x83`), or emits a `'frame'` event for unsolicited frames.

### Continuous inventory

`inventoryContinuous(onTag, duration?)` does **not** use the pending map — responses arrive as a push stream. Each `0x83` frame is parsed by `_parseTagResponse()` into `{ epc: string, rssi: number, antNum: number }` and delivered to the callback directly.

### Events

- `error` — BCC mismatch, write failure, serial port error
- `close` — port closed
- `frame` — unsolicited/unhandled frames
