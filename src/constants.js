'use strict';

// ============================================================
// UHF RFID 通訊協議常數定義
// 基於 UHF Application Layer Communication Protocol v2.12
// ============================================================

// 資料幀標頭（Frame Header）
// 協議支援兩種標頭格式，預設使用 0xC8 0x8C
const FRAME_HEADER = Buffer.from([0xC8, 0x8C]);

// 資料幀結尾（Frame Trailer）= 0x0D 0x0A（CR+LF）
const FRAME_TRAILER = Buffer.from([0x0D, 0x0A]);

// 最小幀長度：Header(2) + Length(2) + CMD(1) + BCC(1) + Trailer(2) = 8 bytes
const MIN_FRAME_LENGTH = 8;

// ============================================================
// CMD 指令碼定義
// ============================================================
const CMD = {
  // --- 裝置版本查詢 ---
  GET_HW_VERSION:       0x00,  // 取得硬體版本號
  GET_HW_VERSION_RESP:  0x01,  // 硬體版本號回應
  GET_FW_VERSION:       0x02,  // 取得韌體版本號
  GET_FW_VERSION_RESP:  0x03,  // 韌體版本號回應
  GET_DEVICE_ID:        0x04,  // 取得模組 ID
  GET_DEVICE_ID_RESP:   0x05,  // 模組 ID 回應

  // --- 設備參數設定 ---
  SET_TX_POWER:         0x10,  // 設定發射功率
  SET_TX_POWER_RESP:    0x11,  // 設定發射功率回應
  GET_TX_POWER:         0x12,  // 取得目前發射功率
  GET_TX_POWER_RESP:    0x13,  // 取得目前發射功率回應

  SET_FREQ:             0x14,  // 固定頻率設定
  SET_FREQ_RESP:        0x15,  // 固定頻率設定回應
  GET_FREQ:             0x16,  // 取得目前固定頻率狀態
  GET_FREQ_RESP:        0x17,  // 取得目前固定頻率狀態回應

  SET_GEN2_PARAM:       0x20,  // 設定 Gen2 參數
  SET_GEN2_PARAM_RESP:  0x21,  // 設定 Gen2 參數回應
  GET_GEN2_PARAM:       0x22,  // 取得 Gen2 參數
  GET_GEN2_PARAM_RESP:  0x23,  // 取得 Gen2 參數回應

  SET_ANTENNA:                  0x28,  // 天線設定
  SET_ANTENNA_RESP:             0x29,  // 天線設定回應
  GET_ANTENNA:                  0x2A,  // 取得天線設定
  GET_ANTENNA_RESP:             0x2B,  // 取得天線設定回應

  GET_RETURN_LOSS:              0x26,  // 取得各天線埠回波損耗
  GET_RETURN_LOSS_RESP:         0x27,  // 各天線埠回波損耗回應

  GET_ANTENNA_CONNECTION:       0x4E,  // 取得天線實體連接狀態
  GET_ANTENNA_CONNECTION_RESP:  0x4F,  // 天線實體連接狀態回應

  SOFTWARE_RESET:               0x68,  // 軟體重置
  SOFTWARE_RESET_RESP:  0x69,  // 軟體重置回應

  // --- 標籤盤點操作 ---
  INVENTORY_SINGLE:          0x80,  // 單次盤點
  INVENTORY_SINGLE_RESP:     0x81,  // 單次盤點回應
  INVENTORY_CONTINUOUS:      0x82,  // 連續盤點
  INVENTORY_CONTINUOUS_RESP: 0x83,  // 連續盤點回應
  STOP_INVENTORY:            0x8C,  // 停止連續盤點
  STOP_INVENTORY_RESP:       0x8D,  // 停止連續盤點回應
};

// ============================================================
// 回應成功/失敗碼
// ============================================================
const RESPONSE_STATUS = {
  SUCCESS: 0x01,
  FAIL:    0x00,
};

// ============================================================
// Gen2 Session 設定值（DByte0 低 3 bits 為 Target，高位為 Session）
// ============================================================
const GEN2_SESSION = {
  S0: 0b00000000,
  S1: 0b00010000,
  S2: 0b00100000,
  S3: 0b00110000,
};

const GEN2_TARGET = {
  A: 0b00000000,
  B: 0b00001000,
};

module.exports = {
  FRAME_HEADER,
  FRAME_TRAILER,
  MIN_FRAME_LENGTH,
  CMD,
  RESPONSE_STATUS,
  GEN2_SESSION,
  GEN2_TARGET,
};
