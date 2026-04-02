'use strict';

const { SerialPort } = require('serialport');
const { EventEmitter } = require('events');
const {
  FRAME_HEADER,
  FRAME_TRAILER,
  MIN_FRAME_LENGTH,
  CMD,
  RESPONSE_STATUS,
} = require('./constants');

// ============================================================
// RFIDReader - UHF RFID 讀取器 SDK
//
// 基於 UHF Application Layer Communication Protocol v2.12
// 通訊介面：UART，預設 115200 baud，8N1
//
// 資料幀格式：
//   [Header 2B][Length 2B][CMD 1B][Data NB][BCC 1B][Trailer 2B]
//
// BCC 計算：Length + CMD + Data 所有 bytes 的 XOR
// ============================================================
class RFIDReader extends EventEmitter {
  /**
   * @param {string} portPath - 串口路徑，例如 /dev/cu.usbserial-BG014A92
   * @param {object} options
   * @param {number} [options.baudRate=115200] - 鮑率
   * @param {number} [options.timeout=3000] - 指令回應逾時（毫秒）
   */
  constructor(portPath, options = {}) {
    super();
    this.portPath = portPath;
    this.baudRate = options.baudRate || 115200;
    this.defaultTimeout = options.timeout || 3000;

    this._port = null;
    // 接收緩衝區，用於累積不完整的幀
    this._rxBuffer = Buffer.alloc(0);
    // 等待回應的 Promise 佇列：{ cmd, resolve, reject, timer }
    this._pendingCommands = new Map();
    // 連續盤點的標籤回呼函數
    this._inventoryCallback = null;
  }

  // ============================================================
  // 連接與斷開
  // ============================================================

  /**
   * 開啟串口連接
   * @returns {Promise<void>}
   */
  connect() {
    return new Promise((resolve, reject) => {
      this._port = new SerialPort({
        path: this.portPath,
        baudRate: this.baudRate,
        dataBits: 8,
        stopBits: 1,
        parity: 'none',
        autoOpen: false,
      });

      this._port.open((err) => {
        if (err) {
          reject(new Error(`無法開啟串口 ${this.portPath}: ${err.message}`));
          return;
        }

        // 監聽原始資料，手動解析幀
        this._port.on('data', (chunk) => this._onData(chunk));
        this._port.on('error', (err) => this.emit('error', err));
        this._port.on('close', () => this.emit('close'));

        resolve();
      });
    });
  }

  /**
   * 關閉串口連接
   * @returns {Promise<void>}
   */
  disconnect() {
    return new Promise((resolve, reject) => {
      if (!this._port || !this._port.isOpen) {
        resolve();
        return;
      }
      this._port.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  // ============================================================
  // 底層幀建構與解析
  // ============================================================

  /**
   * 建立資料幀
   * 格式：[Header 2B][Length 2B][CMD 1B][Data NB][BCC 1B][Trailer 2B]
   *
   * @param {number} cmd - 指令碼
   * @param {Buffer|Array} data - 資料部分（可為空）
   * @returns {Buffer} 完整資料幀
   */
  _buildFrame(cmd, data = []) {
    const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data);

    // 總幀長度 = Header(2) + Length(2) + CMD(1) + Data(N) + BCC(1) + Trailer(2)
    const frameLength = 2 + 2 + 1 + dataBuffer.length + 1 + 2;

    const frame = Buffer.alloc(frameLength);
    let offset = 0;

    // Frame Header
    FRAME_HEADER.copy(frame, offset);
    offset += 2;

    // Frame Length（2 bytes，大端序）
    frame.writeUInt16BE(frameLength, offset);
    offset += 2;

    // CMD
    frame[offset++] = cmd;

    // Data
    dataBuffer.copy(frame, offset);
    offset += dataBuffer.length;

    // BCC = Length(2B) XOR CMD XOR Data 的所有 bytes
    // 注意：BCC 計算範圍不含 Header 和 Trailer
    let bcc = 0;
    // 從 frame[2] 開始（跳過 Header）到 BCC 位置前
    for (let i = 2; i < offset; i++) {
      bcc ^= frame[i];
    }
    frame[offset++] = bcc;

    // Frame Trailer（0x0D 0x0A）
    FRAME_TRAILER.copy(frame, offset);

    return frame;
  }

  /**
   * 接收原始資料時呼叫，累積緩衝區並嘗試解析完整幀
   * @param {Buffer} chunk
   */
  _onData(chunk) {
    // 將新資料附加到緩衝區
    this._rxBuffer = Buffer.concat([this._rxBuffer, chunk]);
    this._parseBuffer();
  }

  /**
   * 從緩衝區中解析完整的資料幀
   * 支援連續資料流中多幀的情況
   */
  _parseBuffer() {
    while (true) {
      // 在緩衝區中搜尋 Frame Header（0xC8 0x8C）
      const headerIdx = this._findHeader(this._rxBuffer);
      if (headerIdx === -1) {
        // 找不到 header，清空緩衝區（保留最後 1 byte 防止 header 被截斷）
        if (this._rxBuffer.length > 1) {
          this._rxBuffer = this._rxBuffer.subarray(this._rxBuffer.length - 1);
        }
        break;
      }

      // 丟棄 header 之前的無效資料
      if (headerIdx > 0) {
        this._rxBuffer = this._rxBuffer.subarray(headerIdx);
      }

      // 至少需要 4 bytes 才能讀取長度欄位
      if (this._rxBuffer.length < 4) break;

      // 讀取幀總長度
      const frameLength = this._rxBuffer.readUInt16BE(2);

      // 長度合理性檢查
      if (frameLength < MIN_FRAME_LENGTH || frameLength > 512) {
        // 無效長度，跳過這個 header byte 繼續搜尋
        this._rxBuffer = this._rxBuffer.subarray(1);
        continue;
      }

      // 資料尚未完整到達，等待更多資料
      if (this._rxBuffer.length < frameLength) break;

      // 取出完整幀
      const frame = this._rxBuffer.subarray(0, frameLength);
      this._rxBuffer = this._rxBuffer.subarray(frameLength);

      // 驗證 Frame Trailer
      if (frame[frameLength - 2] !== 0x0D || frame[frameLength - 1] !== 0x0A) {
        // Trailer 不符，可能是資料錯誤，繼續解析
        continue;
      }

      // 驗證 BCC
      const receivedBcc = frame[frameLength - 3];
      let calculatedBcc = 0;
      for (let i = 2; i < frameLength - 3; i++) {
        calculatedBcc ^= frame[i];
      }

      if (receivedBcc !== calculatedBcc) {
        this.emit('error', new Error(
          `BCC 驗證失敗：收到 0x${receivedBcc.toString(16).padStart(2, '0')}，` +
          `計算值 0x${calculatedBcc.toString(16).padStart(2, '0')}`
        ));
        continue;
      }

      // 解析幀內容
      const cmd = frame[4];
      // Data 範圍：frame[5] 到 frame[frameLength - 4]（BCC 之前）
      const data = frame.subarray(5, frameLength - 3);

      this._handleFrame(cmd, data);
    }
  }

  /**
   * 在 Buffer 中搜尋 Frame Header 的位置
   * @param {Buffer} buf
   * @returns {number} Header 的起始索引，找不到返回 -1
   */
  _findHeader(buf) {
    for (let i = 0; i < buf.length - 1; i++) {
      if (buf[i] === 0xC8 && buf[i + 1] === 0x8C) {
        return i;
      }
    }
    return -1;
  }

  /**
   * 處理解析完成的幀
   * @param {number} cmd - 指令碼
   * @param {Buffer} data - 資料部分
   */
  _handleFrame(cmd, data) {
    // 檢查是否有等待此回應的 pending command
    if (this._pendingCommands.has(cmd)) {
      const pending = this._pendingCommands.get(cmd);
      this._pendingCommands.delete(cmd);
      clearTimeout(pending.timer);
      pending.resolve(data);
      return;
    }

    // 連續盤點回應（0x83）透過 callback 處理
    if (cmd === CMD.INVENTORY_CONTINUOUS_RESP) {
      if (this._inventoryCallback) {
        const tag = this._parseTagResponse(data);
        if (tag) this._inventoryCallback(tag);
      }
      return;
    }

    // 其他未預期的回應，觸發事件供外部處理
    this.emit('frame', { cmd, data });
  }

  /**
   * 發送指令並等待對應的回應
   *
   * @param {number} cmd - 發送的指令碼
   * @param {Buffer|Array} data - 資料部分
   * @param {number} expectedRespCmd - 期望收到的回應指令碼
   * @param {number} [timeout] - 逾時毫秒數
   * @returns {Promise<Buffer>} 回應的 data 部分
   */
  _sendCommand(cmd, data, expectedRespCmd, timeout) {
    return new Promise((resolve, reject) => {
      const frame = this._buildFrame(cmd, data);
      const timeoutMs = timeout || this.defaultTimeout;

      // 設定逾時計時器
      const timer = setTimeout(() => {
        this._pendingCommands.delete(expectedRespCmd);
        reject(new Error(
          `指令 0x${cmd.toString(16).padStart(2, '0')} 等待回應逾時（${timeoutMs}ms）`
        ));
      }, timeoutMs);

      // 將等待回應登記到 Map
      this._pendingCommands.set(expectedRespCmd, { resolve, reject, timer });

      // 發送資料幀
      this._port.write(frame, (err) => {
        if (err) {
          this._pendingCommands.delete(expectedRespCmd);
          clearTimeout(timer);
          reject(new Error(`寫入串口失敗: ${err.message}`));
        }
      });
    });
  }

  // ============================================================
  // 標籤回應解析工具
  // ============================================================

  /**
   * 解析盤點回應中的標籤資訊
   * 回應格式：PC(2B) + EPC(NB) + RSSI(2B) + AntNum(1B)
   *
   * EPC 長度由 PC 決定：PC bits[15:11] × 2 = EPC 位元組數
   *
   * @param {Buffer} data
   * @returns {{ epc: string, rssi: number, antNum: number }|null}
   */
  _parseTagResponse(data) {
    if (!data || data.length < 5) return null;

    const pc = data.readUInt16BE(0);
    // PC 高 5 bits（bits 15~11）× 2 = EPC 位元組數
    const epcLength = ((pc >> 11) & 0x1F) * 2;

    if (data.length < 2 + epcLength + 2 + 1) return null;

    const epc = data.subarray(2, 2 + epcLength).toString('hex').toUpperCase();

    // RSSI：16-bit 有符號整數（二補數），實際值 = 原始值 / 10（單位 dBm）
    const rssiRaw = data.readInt16BE(2 + epcLength);
    const rssi = rssiRaw / 10;

    const antNum = data[2 + epcLength + 2];

    return { epc, rssi, antNum };
  }

  // ============================================================
  // Setup 相關方法
  // ============================================================

  /**
   * 取得硬體版本號
   * CMD: 0x00，回應 CMD: 0x01
   *
   * @returns {Promise<{ major: number, minor: number, patch: number }>}
   */
  async getHardwareVersion() {
    const resp = await this._sendCommand(
      CMD.GET_HW_VERSION, [], CMD.GET_HW_VERSION_RESP
    );
    return {
      major: resp[0],
      minor: resp[1],
      patch: resp[2],
    };
  }

  /**
   * 取得韌體版本號
   * CMD: 0x02，回應 CMD: 0x03
   *
   * @returns {Promise<{ major: number, minor: number, patch: number }>}
   */
  async getFirmwareVersion() {
    const resp = await this._sendCommand(
      CMD.GET_FW_VERSION, [], CMD.GET_FW_VERSION_RESP
    );
    return {
      major: resp[0],
      minor: resp[1],
      patch: resp[2],
    };
  }

  /**
   * 取得裝置 ID
   * CMD: 0x04，回應 CMD: 0x05
   * 回應資料：4 bytes 模組 ID
   *
   * @returns {Promise<string>} ID 的十六進位字串，例如 "F1F2F3F4"
   */
  async getDeviceId() {
    const resp = await this._sendCommand(
      CMD.GET_DEVICE_ID, [], CMD.GET_DEVICE_ID_RESP
    );
    return resp.toString('hex').toUpperCase();
  }

  /**
   * 設定發射功率
   * CMD: 0x10，回應 CMD: 0x11
   *
   * 資料格式：Status(1B) + AntennaID(1B) + ReadPower(2B) + WritePower(2B)
   * 功率值 = dBm × 100，以大端序 16-bit 整數傳送
   *
   * @param {number} antennaId - 天線編號（1-based）
   * @param {number} powerDbm - 功率值（dBm），例如 30
   * @param {boolean} [save=false] - 是否斷電保存設定
   * @returns {Promise<boolean>} 設定是否成功
   */
  async setTxPower(antennaId, powerDbm, save = false) {
    const status = save ? 0x02 : 0x00;
    const powerRaw = Math.round(powerDbm * 100);

    const data = Buffer.alloc(6);
    data[0] = status;
    data[1] = antennaId;
    data.writeUInt16BE(powerRaw, 2);  // Read Power（目前協議中保留，與 Write Power 相同）
    data.writeUInt16BE(powerRaw, 4);  // Write Power

    const resp = await this._sendCommand(
      CMD.SET_TX_POWER, data, CMD.SET_TX_POWER_RESP
    );
    return resp[0] === RESPONSE_STATUS.SUCCESS;
  }

  /**
   * 取得天線實體連接狀態
   * CMD: 0x4E，回應 CMD: 0x4F
   *
   * 回應資料：2 bytes（DByte1 = 天線16~9，DByte0 = 天線8~1）
   * 各 bit 為 1 表示該天線已接上，0 表示未接
   *
   * @returns {Promise<number[]>} 已連接的天線編號陣列（1-based），例如 [1, 3]
   */
  /**
   * 取得各天線埠的回波損耗（須先用 setAntenna 啟用欲量測的埠）
   * CMD: 0x26，回應 CMD: 0x27
   *
   * 回應格式：[Port1(1B)][ReLoss1(1B)][Port2(1B)][ReLoss2(1B)]...
   * ReLoss = 0 表示該埠未啟用；值越大表示天線匹配越好（實際有接天線通常 > 10 dB）
   *
   * @returns {Promise<Array<{port: number, returnLoss: number}>>}
   */
  async getReturnLoss() {
    const resp = await this._sendCommand(
      CMD.GET_RETURN_LOSS, [], CMD.GET_RETURN_LOSS_RESP
    );
    const result = [];
    for (let i = 0; i + 1 < resp.length; i += 2) {
      result.push({ port: resp[i], returnLoss: resp[i + 1] });
    }
    return result;
  }

  async getAntennaConnection() {
    const resp = await this._sendCommand(
      CMD.GET_ANTENNA_CONNECTION, [], CMD.GET_ANTENNA_CONNECTION_RESP
    );
    const mask = (resp[0] << 8) | resp[1];  // DByte1 高位，DByte0 低位
    const connected = [];
    for (let i = 0; i < 16; i++) {
      if (mask & (1 << i)) connected.push(i + 1);
    }
    return connected;
  }

  /**
   * 設定天線
   * CMD: 0x28，回應 CMD: 0x29
   *
   * 資料格式：DByte2(save) + DByte1(天線 16~9 位元圖) + DByte0(天線 8~1 位元圖)
   * 位元為 1 表示該天線啟用
   *
   * @param {number} antennaMask - 天線位元圖（16-bit），bit0=天線1，bit1=天線2...
   * @param {boolean} [save=false] - 是否斷電保存設定
   * @returns {Promise<boolean>} 設定是否成功
   */
  async setAntenna(antennaMask, save = false) {
    const data = Buffer.alloc(3);
    data[0] = save ? 0x01 : 0x00;
    data[1] = (antennaMask >> 8) & 0xFF;  // 天線 16~9
    data[2] = antennaMask & 0xFF;          // 天線 8~1

    const resp = await this._sendCommand(
      CMD.SET_ANTENNA, data, CMD.SET_ANTENNA_RESP
    );
    return resp[0] === RESPONSE_STATUS.SUCCESS;
  }

  /**
   * 軟體重置裝置
   * CMD: 0x68，回應 CMD: 0x69
   *
   * @returns {Promise<boolean>} 重置是否成功
   */
  async softwareReset() {
    const resp = await this._sendCommand(
      CMD.SOFTWARE_RESET, [], CMD.SOFTWARE_RESET_RESP
    );
    return resp[0] === RESPONSE_STATUS.SUCCESS;
  }

  // ============================================================
  // Inventory 盤點相關方法
  // ============================================================

  /**
   * 單次盤點
   * CMD: 0x80，回應 CMD: 0x81
   *
   * 只回傳一個標籤，若無標籤則逾時（不回應）
   *
   * @param {number} [timeout=3000] - 等待逾時毫秒數
   * @returns {Promise<{ epc: string, rssi: number, antNum: number }|null>}
   */
  async inventorySingle(timeout = 3000) {
    try {
      // 資料欄位：兩個保留字節 0x00 0x00
      const resp = await this._sendCommand(
        CMD.INVENTORY_SINGLE, [0x00, 0x00], CMD.INVENTORY_SINGLE_RESP, timeout
      );
      return this._parseTagResponse(resp);
    } catch (err) {
      // 逾時表示沒有找到標籤
      if (err.message.includes('逾時')) return null;
      throw err;
    }
  }

  /**
   * 啟動連續盤點
   * CMD: 0x82，持續收到回應 CMD: 0x83，直到呼叫 stopInventory()
   *
   * 在 duration 時間後自動停止，或手動呼叫 stopInventory()
   *
   * @param {Function} onTag - 每發現一個標籤時呼叫的 callback
   *   callback 參數：{ epc: string, rssi: number, antNum: number }
   * @param {number} [duration=0] - 自動停止的毫秒數（0 = 不自動停止）
   * @returns {Promise<void>} 連續盤點啟動後 resolve（不等待停止）
   */
  async inventoryContinuous(onTag, duration = 0) {
    this._inventoryCallback = onTag;

    // 發送連續盤點指令（Num1=0x00, Num0=0x00 為一般模式）
    const frame = this._buildFrame(CMD.INVENTORY_CONTINUOUS, [0x00, 0x00]);
    await new Promise((resolve, reject) => {
      this._port.write(frame, (err) => {
        if (err) reject(new Error(`發送連續盤點指令失敗: ${err.message}`));
        else resolve();
      });
    });

    // 若指定持續時間，自動停止
    if (duration > 0) {
      await new Promise((resolve) => setTimeout(resolve, duration));
      await this.stopInventory();
    }
  }

  /**
   * 停止連續盤點
   * CMD: 0x8C，回應 CMD: 0x8D
   *
   * @returns {Promise<boolean>} 停止是否成功
   */
  async stopInventory() {
    this._inventoryCallback = null;

    try {
      const resp = await this._sendCommand(
        CMD.STOP_INVENTORY, [], CMD.STOP_INVENTORY_RESP
      );
      return resp[0] === RESPONSE_STATUS.SUCCESS;
    } catch (err) {
      // 若讀取器已無標籤在盤點也可能直接成功
      return true;
    }
  }
}

module.exports = RFIDReader;
