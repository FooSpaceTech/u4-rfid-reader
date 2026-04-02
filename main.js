'use strict';

const RFIDReader = require('./src/rfid-sdk');
const Database = require('better-sqlite3');
const path = require('path');

// ============================================================
// 設定
// ============================================================
const DEVICE_PATH = '/dev/cu.usbserial-BG014A92';
const SCAN_DURATION_MS = 6000;   // 每輪掃描時間
const SCAN_INTERVAL_MS = 15000;  // 兩輪之間的間隔
const RETURN_LOSS_THRESHOLD = 5; // dB，超過此值視為有接天線
const DB_PATH = path.join(__dirname, 'rfid_scan.db');

// ============================================================
// 資料庫初始化
// ============================================================
function initDb() {
  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id  TEXT,
      hw_version TEXT,
      fw_version TEXT,
      antennas   TEXT,
      started_at DATETIME DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS rounds (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id   INTEGER REFERENCES sessions(id),
      round_number INTEGER,
      started_at   DATETIME,
      ended_at     DATETIME,
      total_reads  INTEGER,
      unique_tags  INTEGER
    );
    CREATE TABLE IF NOT EXISTS tag_reads (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      round_id    INTEGER REFERENCES rounds(id),
      epc         TEXT,
      rssi        REAL,
      antenna_num INTEGER,
      read_at     DATETIME DEFAULT (datetime('now','localtime'))
    );
  `);
  return db;
}

// ============================================================
// 工具函式
// ============================================================
// 可被 SIGINT 中斷的 sleep
function interruptibleSleep(ms, shouldStop) {
  return new Promise((resolve) => {
    const tick = 200;
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += tick;
      if (elapsed >= ms || shouldStop()) {
        clearInterval(timer);
        resolve();
      }
    }, tick);
  });
}

function isoNow() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

// ============================================================
// 主程式
// ============================================================
async function main() {
  const reader = new RFIDReader(DEVICE_PATH, { timeout: 3000 });
  reader.on('error', (err) => console.error('[錯誤]', err.message));

  let stopping = false;
  process.on('SIGINT', () => {
    console.log('\n[系統] 收到停止訊號，等待本輪結束後退出...');
    stopping = true;
  });

  // ---- 連接裝置 ----
  console.log(`[初始化] 連接 ${DEVICE_PATH}...`);
  await reader.connect();
  console.log('[初始化] 連接成功');

  const hwVersion = await reader.getHardwareVersion();
  const fwVersion = await reader.getFirmwareVersion();
  const deviceId  = await reader.getDeviceId();
  console.log(`[版本] HW: V${hwVersion.major}.${hwVersion.minor}.${hwVersion.patch}  FW: V${fwVersion.major}.${fwVersion.minor}.${fwVersion.patch}  ID: ${deviceId}`);

  // ---- 偵測天線 ----
  await reader.setAntenna(0xFFFF, false);
  const returnLosses = await reader.getReturnLoss();
  console.log('[天線偵測] ' + returnLosses.map(r => `天線${r.port}=${r.returnLoss}dB`).join('  '));

  const connectedAntennas = returnLosses
    .filter(r => r.returnLoss > RETURN_LOSS_THRESHOLD)
    .map(r => r.port);

  if (connectedAntennas.length === 0) {
    await reader.disconnect();
    throw new Error('未偵測到任何已接上的天線，請檢查天線連接');
  }
  console.log(`[天線] 已連接：[${connectedAntennas.join(', ')}]`);

  for (const antId of connectedAntennas) {
    await reader.setTxPower(antId, 30, false);
  }
  const antMask = connectedAntennas.reduce((m, id) => m | (1 << (id - 1)), 0);
  await reader.setAntenna(antMask, false);

  // ---- 初始化資料庫 ----
  const db = initDb();
  const insertSession = db.prepare(
    'INSERT INTO sessions (device_id, hw_version, fw_version, antennas) VALUES (?, ?, ?, ?)'
  );
  const sessionId = insertSession.run(
    deviceId,
    `V${hwVersion.major}.${hwVersion.minor}.${hwVersion.patch}`,
    `V${fwVersion.major}.${fwVersion.minor}.${fwVersion.patch}`,
    JSON.stringify(connectedAntennas)
  ).lastInsertRowid;
  console.log(`[DB] Session #${sessionId} 已建立，資料庫：${DB_PATH}`);

  const insertRound   = db.prepare('INSERT INTO rounds (session_id, round_number, started_at) VALUES (?, ?, ?)');
  const updateRound   = db.prepare('UPDATE rounds SET ended_at=?, total_reads=?, unique_tags=? WHERE id=?');
  const insertTagRead = db.prepare('INSERT INTO tag_reads (round_id, epc, rssi, antenna_num) VALUES (?, ?, ?, ?)');
  const batchInsert   = db.transaction((roundId, reads) => {
    for (const r of reads) insertTagRead.run(roundId, r.epc, r.rssi, r.antNum);
  });

  // ---- 主迴圈 ----
  let roundNumber = 0;
  console.log('\n[系統] 開始循環掃描。按 Ctrl+C 停止。\n');

  while (!stopping) {
    roundNumber++;
    const roundStarted = isoNow();
    const roundRow = insertRound.run(sessionId, roundNumber, roundStarted);
    const roundId = roundRow.lastInsertRowid;

    console.log(`[第 ${roundNumber} 輪] 開始掃描（${SCAN_DURATION_MS / 1000} 秒）...`);

    const tagReads = [];
    await reader.inventoryContinuous((tag) => {
      tagReads.push(tag);
    }, SCAN_DURATION_MS);

    const roundEnded = isoNow();
    const uniqueTags = new Set(tagReads.map(r => r.epc)).size;

    batchInsert(roundId, tagReads);
    updateRound.run(roundEnded, tagReads.length, uniqueTags, roundId);

    console.log(`[第 ${roundNumber} 輪] 結束｜讀取 ${tagReads.length} 筆｜不重複標籤 ${uniqueTags} 個`);

    if (!stopping) {
      console.log(`[系統] 等待 ${SCAN_INTERVAL_MS / 1000} 秒後進行下一輪...\n`);
      await interruptibleSleep(SCAN_INTERVAL_MS, () => stopping);
    }
  }

  // ---- 結束 ----
  console.log(`\n[系統] 結束，共完成 ${roundNumber} 輪掃描`);
  console.log(`[系統] 資料已儲存至 ${DB_PATH}`);
  db.close();
  await reader.disconnect();
  console.log('[系統] 已斷開連接');
}

main().catch((err) => {
  console.error('[致命錯誤]', err.message);
  process.exit(1);
});
