'use strict';

const Database = require('better-sqlite3');
const ExcelJS  = require('exceljs');
const path     = require('path');
const fs       = require('fs');

const DB_PATH = path.join(__dirname, 'rfid_scan.db');

// ============================================================
// 解析參數：--session <id>
// ============================================================
function parseArgs() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--session');
  return idx !== -1 ? parseInt(args[idx + 1], 10) : null;
}

// ============================================================
// 統計工具
// ============================================================
function stddev(values) {
  if (values.length === 0) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

// ============================================================
// 樣式輔助
// ============================================================
function headerStyle(bold = true) {
  return {
    font: { bold },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4472C4' } },
    font: { bold: true, color: { argb: 'FFFFFFFF' } },
    alignment: { horizontal: 'center', vertical: 'middle' },
    border: {
      top:    { style: 'thin' },
      left:   { style: 'thin' },
      bottom: { style: 'thin' },
      right:  { style: 'thin' },
    },
  };
}

function dataStyle(even) {
  return {
    fill: even
      ? { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9F0FB' } }
      : undefined,
    alignment: { horizontal: 'center', vertical: 'middle' },
    border: {
      top:    { style: 'thin', color: { argb: 'FFD9D9D9' } },
      left:   { style: 'thin', color: { argb: 'FFD9D9D9' } },
      bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
      right:  { style: 'thin', color: { argb: 'FFD9D9D9' } },
    },
  };
}

function applyHeaderRow(row, style) {
  row.eachCell((cell) => Object.assign(cell, style));
  row.height = 20;
}

function applyDataRow(row, even) {
  const style = dataStyle(even);
  row.eachCell((cell) => Object.assign(cell, style));
}

// ============================================================
// 主程式
// ============================================================
async function main() {
  if (!fs.existsSync(DB_PATH)) {
    console.error(`找不到資料庫：${DB_PATH}`);
    process.exit(1);
  }

  const db = new Database(DB_PATH, { readonly: true });
  const sessionId = parseArgs() ??
    db.prepare('SELECT id FROM sessions ORDER BY id DESC LIMIT 1').get()?.id;

  if (!sessionId) {
    console.error('資料庫中沒有任何 session 資料');
    process.exit(1);
  }

  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!session) {
    console.error(`找不到 Session #${sessionId}`);
    process.exit(1);
  }
  console.log(`[匯出] Session #${sessionId}  裝置 ${session.device_id}  開始 ${session.started_at}`);

  const rounds = db.prepare(
    'SELECT * FROM rounds WHERE session_id = ? ORDER BY round_number'
  ).all(sessionId);

  const tagReads = db.prepare(`
    SELECT tr.* FROM tag_reads tr
    JOIN rounds r ON tr.round_id = r.id
    WHERE r.session_id = ?
  `).all(sessionId);

  db.close();

  // ---- 計算統計 ----
  const totalRounds = rounds.length;
  const totalReads  = tagReads.length;

  // 按 EPC 彙整
  const tagMap = new Map();
  for (const read of tagReads) {
    if (!tagMap.has(read.epc)) {
      tagMap.set(read.epc, { reads: [], roundsSeen: new Set(), antennas: new Set() });
    }
    const entry = tagMap.get(read.epc);
    entry.reads.push(read.rssi);
    entry.roundsSeen.add(read.round_id);
    entry.antennas.add(read.antenna_num);
  }

  const tagStats = Array.from(tagMap.entries()).map(([epc, entry]) => {
    const roundsSeen  = entry.roundsSeen.size;
    const totalTagReads = entry.reads.length;
    const avgRssi     = entry.reads.reduce((a, b) => a + b, 0) / totalTagReads;
    const rssiStddev  = stddev(entry.reads);
    const readRate    = totalRounds > 0 ? (roundsSeen / totalRounds) * 100 : 0;
    const avgReadsPerRound = totalRounds > 0 ? totalTagReads / totalRounds : 0;
    return {
      epc,
      roundsSeen,
      totalRounds,
      readRate,
      totalTagReads,
      avgReadsPerRound,
      avgRssi,
      rssiStddev,
      antennas: Array.from(entry.antennas).sort().join(', '),
    };
  }).sort((a, b) => b.readRate - a.readRate);

  const overallReadRate = tagStats.length > 0
    ? tagStats.reduce((s, t) => s + t.readRate, 0) / tagStats.length
    : 0;

  const avgReadsPerRound = totalRounds > 0 ? totalReads / totalRounds : 0;

  // ---- 建立 Excel ----
  const wb = new ExcelJS.Workbook();
  wb.creator = 'RFID Scanner';
  wb.created = new Date();

  // === Sheet 1: 總覽 ===
  const wsOverview = wb.addWorksheet('總覽');
  wsOverview.getColumn(1).width = 26;
  wsOverview.getColumn(2).width = 36;

  const overviewRows = [
    ['Session ID',        session.id],
    ['裝置 ID',           session.device_id],
    ['硬體版本',          session.hw_version],
    ['韌體版本',          session.fw_version],
    ['啟用天線',          JSON.parse(session.antennas).map(n => `天線${n}`).join(', ')],
    ['掃描開始時間',      session.started_at],
    ['總輪數',            totalRounds],
    ['總讀取次數',        totalReads],
    ['不重複標籤數',      tagStats.length],
    ['平均每輪讀取數',    avgReadsPerRound.toFixed(1)],
    ['標籤平均出現率',    `${overallReadRate.toFixed(1)} %`],
  ];

  for (const [i, [label, value]] of overviewRows.entries()) {
    const row = wsOverview.addRow([label, value]);
    row.getCell(1).font  = { bold: true };
    row.getCell(1).fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD6E4F7' } };
    row.getCell(2).alignment = { horizontal: 'left' };
    if (i % 2 === 0) {
      row.getCell(2).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F7FF' } };
    }
    row.height = 18;
  }

  // === Sheet 2: 每輪統計 ===
  const wsRounds = wb.addWorksheet('每輪統計');
  wsRounds.columns = [
    { header: '輪次',     key: 'round_number', width: 10 },
    { header: '開始時間', key: 'started_at',   width: 24 },
    { header: '結束時間', key: 'ended_at',     width: 24 },
    { header: '讀取次數', key: 'total_reads',  width: 14 },
    { header: '不重複標籤', key: 'unique_tags', width: 14 },
  ];
  applyHeaderRow(wsRounds.getRow(1), headerStyle());
  for (const [i, round] of rounds.entries()) {
    const row = wsRounds.addRow(round);
    applyDataRow(row, i % 2 === 0);
  }

  // === Sheet 3: 標籤穩定度 ===
  const wsStability = wb.addWorksheet('標籤穩定度');
  wsStability.columns = [
    { header: 'EPC',           key: 'epc',              width: 28 },
    { header: '出現輪數',      key: 'roundsSeen',        width: 12 },
    { header: '總輪數',        key: 'totalRounds',       width: 10 },
    { header: '出現率 (%)',    key: 'readRate',          width: 13 },
    { header: '總讀取次數',    key: 'totalTagReads',     width: 14 },
    { header: '平均每輪讀取', key: 'avgReadsPerRound',  width: 16 },
    { header: '平均 RSSI (dBm)', key: 'avgRssi',        width: 18 },
    { header: 'RSSI 標準差',  key: 'rssiStddev',        width: 14 },
    { header: '使用天線',      key: 'antennas',          width: 12 },
  ];
  applyHeaderRow(wsStability.getRow(1), headerStyle());
  for (const [i, tag] of tagStats.entries()) {
    const row = wsStability.addRow({
      ...tag,
      readRate:         parseFloat(tag.readRate.toFixed(1)),
      avgReadsPerRound: parseFloat(tag.avgReadsPerRound.toFixed(2)),
      avgRssi:          parseFloat(tag.avgRssi.toFixed(1)),
      rssiStddev:       parseFloat(tag.rssiStddev.toFixed(2)),
    });
    applyDataRow(row, i % 2 === 0);

    // 出現率低於 80% 標紅
    const rateCell = row.getCell('readRate');
    if (tag.readRate < 80) {
      rateCell.font = { bold: true, color: { argb: 'FFCC0000' } };
    } else {
      rateCell.font = { bold: true, color: { argb: 'FF006600' } };
    }
  }

  // ---- 輸出檔案 ----
  const outFile = path.join(__dirname, `rfid_report_session${sessionId}_${Date.now()}.xlsx`);
  await wb.xlsx.writeFile(outFile);
  console.log(`[匯出] 完成：${outFile}`);
}

main().catch((err) => {
  console.error('[錯誤]', err.message);
  process.exit(1);
});
