// Data sources. Every rower source emits the same normalized sample about once a second:
//   { at, distance, strokeRate, split500, watts, strokes, heartRate }
//   at:         ms timestamp
//   distance:   metres since connect
//   strokeRate: strokes per minute (null when stopped)
//   split500:   seconds per 500 m (null when stopped)
// The rest of the app only sees these samples, so swapping USB for Bluetooth changes nothing else.

import { parseS4Line, parseRowerData, parseHeartRate } from './parsers.js';

class Source {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.listeners = new Set();
    this.state = { distance: 0, strokeRate: null, split500: null, watts: null, strokes: 0, heartRate: null };
    this.connected = false;
  }
  onSample(fn) { this.listeners.add(fn); }
  _now() { return Date.now(); }
  _emit() {
    const s = { ...this.state, at: this._now() };
    for (const fn of this.listeners) fn(s);
  }
  _startTicker(intervalMs = 1000) {
    this._ticker = setInterval(() => {
      try { this._update?.(); } catch (e) { this.log('update error: ' + e.message); }
      this._emit();
    }, intervalMs);
  }
  async disconnect() {
    clearInterval(this._ticker);
    this.connected = false;
  }
}

// ---------------------------------------------------------------------------
// Serial over USB: Web Serial if the browser has it, otherwise WebUSB (CDC-ACM).
// ---------------------------------------------------------------------------
export class SerialTransport {
  constructor(log = () => {}) {
    this.log = log;
    this.enc = new TextEncoder();
    this.dec = new TextDecoder();
  }

  async open(onData) {
    this.onData = onData;
    if ('serial' in navigator) {
      try {
        await this._openSerial();
        return;
      } catch (e) {
        if (e.name === 'NotFoundError' || !('usb' in navigator)) throw e; // user cancelled, or no fallback
        this.log(`Web Serial failed (${e.message}); trying WebUSB`);
      }
    }
    if ('usb' in navigator) return this._openUsb();
    throw new Error('This browser has neither Web Serial nor WebUSB. Use Chrome on Android or desktop.');
  }

  async _openSerial() {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 19200 });
    this.kind = 'serial';
    this.port = port;
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.log('USB connected (Web Serial)');
    (async () => {
      try {
        while (true) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.onData(this.dec.decode(value, { stream: true }));
        }
      } catch (e) {
        this.log('Serial read stopped: ' + e.message);
      }
    })();
  }

  async _openUsb() {
    const dev = await navigator.usb.requestDevice({ filters: [] });
    await dev.open();
    if (!dev.configuration) await dev.selectConfiguration(1);

    let ctrlIf = null;
    let dataIf = null;
    for (const intf of dev.configuration.interfaces) {
      const alt = intf.alternates[0];
      if (alt.interfaceClass === 0x02 && !ctrlIf) ctrlIf = intf; // CDC control
      if (alt.interfaceClass === 0x0a && !dataIf) dataIf = intf; // CDC data
    }
    if (!dataIf) {
      dataIf = dev.configuration.interfaces.find((i) =>
        i.alternates[0].endpoints.some((e) => e.type === 'bulk' && e.direction === 'in'));
    }
    if (!dataIf) throw new Error('No serial data interface found on this USB device');

    if (ctrlIf) await dev.claimInterface(ctrlIf.interfaceNumber).catch((e) => this.log('claim control: ' + e.message));
    await dev.claimInterface(dataIf.interfaceNumber);

    const eps = dataIf.alternates[0].endpoints;
    this.inEp = eps.find((e) => e.direction === 'in' && e.type === 'bulk');
    this.outEp = eps.find((e) => e.direction === 'out' && e.type === 'bulk');

    // CDC-ACM setup: 19200 baud, 8 data bits, no parity, 1 stop bit; raise DTR + RTS.
    const ifNum = ctrlIf ? ctrlIf.interfaceNumber : 0;
    const lc = new DataView(new ArrayBuffer(7));
    lc.setUint32(0, 19200, true); lc.setUint8(4, 0); lc.setUint8(5, 0); lc.setUint8(6, 8);
    await dev.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: ifNum }, lc.buffer)
      .catch((e) => this.log('SET_LINE_CODING: ' + e.message));
    await dev.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: 0x03, index: ifNum })
      .catch((e) => this.log('SET_CONTROL_LINE_STATE: ' + e.message));

    this.kind = 'usb';
    this.dev = dev;
    this.usbOpen = true;
    this.log(`USB connected (WebUSB): ${dev.productName || 'device'} ${dev.vendorId.toString(16)}:${dev.productId.toString(16)}`);

    (async () => {
      while (this.usbOpen) {
        try {
          const r = await dev.transferIn(this.inEp.endpointNumber, this.inEp.packetSize || 64);
          if (r.status === 'stall') { await dev.clearHalt('in', this.inEp.endpointNumber); continue; }
          if (r.data && r.data.byteLength) this.onData(this.dec.decode(r.data, { stream: true }));
        } catch (e) {
          if (this.usbOpen) this.log('USB read error: ' + e.message);
          break;
        }
      }
    })();
  }

  async write(str) {
    const bytes = this.enc.encode(str);
    if (this.kind === 'serial') return this.writer.write(bytes);
    if (this.kind === 'usb') return this.dev.transferOut(this.outEp.endpointNumber, bytes);
  }

  async close() {
    try {
      if (this.kind === 'serial') {
        await this.reader?.cancel().catch(() => {});
        this.reader?.releaseLock();
        this.writer?.releaseLock();
        await this.port?.close();
      } else if (this.kind === 'usb') {
        this.usbOpen = false;
        await this.dev?.close();
      }
    } catch (e) {
      this.log('close: ' + e.message);
    }
  }
}

// ---------------------------------------------------------------------------
// WaterRower S4 over the USB cable
// ---------------------------------------------------------------------------
// Registers polled (addresses from the S4 USB protocol / PiRowFlo's memory map):
//   055 total distance (m), 140 total strokes, 088 watts
// Split and stroke rate are worked out here from distance and stroke events,
// so they don't depend on the S4's own pace registers.
const S4_POLL = ['IRD055', 'IRD140', 'IRD088'];

export class S4Source extends Source {
  constructor(opts) {
    super(opts);
    this.name = 'S4 over USB';
  }

  async connect() {
    this.transport = new SerialTransport(this.log);
    this.buf = '';
    this.lineCount = 0;
    this.strokeTimes = [];
    this.hist = [];
    this.lastRawDist = null;
    this.seCount = 0;
    this.haveStrokeReg = false;
    await this.transport.open((chunk) => this._onChunk(chunk));
    await this.transport.write('USB\r\n');
    this.connected = true;
    let i = 0;
    this._poller = setInterval(() => {
      this.transport.write(S4_POLL[i++ % S4_POLL.length] + '\r\n').catch((e) => this.log('write failed: ' + e.message));
    }, 300);
    this._startTicker();
  }

  _onChunk(chunk) {
    this.buf += chunk;
    const lines = this.buf.split(/\r\n|\r|\n/);
    this.buf = lines.pop();
    for (const line of lines) {
      const m = parseS4Line(line);
      if (!m) continue;
      if (this.lineCount++ < 40) this.log('S4 raw: ' + line.trim()); // first lines, for debugging
      this._handle(m, line);
    }
  }

  _handle(m, line) {
    switch (m.type) {
      case 'hello': this.log('S4 handshake OK (_WR_)'); break;
      case 'strokeEnd':
        this.strokeTimes.push(Date.now());
        if (this.strokeTimes.length > 5) this.strokeTimes.shift();
        this.seCount++;
        if (!this.haveStrokeReg) this.state.strokes = this.seCount;
        break;
      case 'register': this._register(m); break;
      case 'ping': case 'pulse': case 'strokeStart': case 'version': break;
      case 'error': this.log('S4 replied ERROR'); break;
      default: this.log('S4 unknown: ' + line.trim());
    }
  }

  _register(m) {
    if (m.addr === '055') {
      const raw = m.value;
      if (this.lastRawDist == null) this.lastRawDist = raw;
      // If the S4 resets its counter, raw drops; count from zero again.
      const delta = raw >= this.lastRawDist ? raw - this.lastRawDist : raw;
      if (delta < 50) this.state.distance += delta; // ignore glitches (>50 m in ~1 s)
      this.lastRawDist = raw;
    } else if (m.addr === '140') {
      if (this.strokeBase == null) this.strokeBase = m.value;
      this.haveStrokeReg = true;
      this.state.strokes = Math.max(0, m.value - this.strokeBase);
    } else if (m.addr === '088') {
      this.state.watts = m.value;
    }
  }

  _update() {
    const now = Date.now();
    this.hist.push({ t: now, d: this.state.distance });
    while (this.hist.length && now - this.hist[0].t > 8000) this.hist.shift();
    const a = this.hist[0];
    const b = this.hist[this.hist.length - 1];
    const dd = b.d - a.d;
    const dt = (b.t - a.t) / 1000;
    this.state.split500 = dt >= 3 && dd >= 2 ? (500 * dt) / dd : null;

    const st = this.strokeTimes;
    if (st.length >= 2 && now - st[st.length - 1] < 6000) {
      const avgGap = (st[st.length - 1] - st[0]) / (st.length - 1);
      this.state.strokeRate = 60000 / avgGap;
    } else {
      this.state.strokeRate = null;
    }
  }

  async disconnect() {
    clearInterval(this._poller);
    await super.disconnect();
    await this.transport?.close();
  }
}

// ---------------------------------------------------------------------------
// Bluetooth rower (FTMS): ComModule, PiRowFlo, an ESP32 bridge, etc.
// ---------------------------------------------------------------------------
export class FtmsSource extends Source {
  constructor(opts) {
    super(opts);
    this.name = 'Bluetooth rower';
  }

  async connect() {
    if (!('bluetooth' in navigator)) throw new Error('Web Bluetooth not available. Use Chrome on Android or desktop.');
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: [0x1826] }] });
    dev.addEventListener('gattserverdisconnected', () => { this.connected = false; this.log('Rower Bluetooth disconnected'); });
    const gatt = await dev.gatt.connect();
    const svc = await gatt.getPrimaryService(0x1826);
    const ch = await svc.getCharacteristic(0x2ad1);
    this.lastTotal = null;
    ch.addEventListener('characteristicvaluechanged', (e) => this._onData(parseRowerData(e.target.value)));
    await ch.startNotifications();
    this.dev = dev;
    this.connected = true;
    this.log('Bluetooth rower connected: ' + (dev.name || 'unnamed'));
    this._startTicker();
  }

  _onData(r) {
    if (r.totalDistance != null) {
      if (this.lastTotal == null) this.lastTotal = r.totalDistance;
      const delta = r.totalDistance >= this.lastTotal ? r.totalDistance - this.lastTotal : r.totalDistance;
      if (delta < 50) this.state.distance += delta;
      this.lastTotal = r.totalDistance;
    }
    if (r.strokeRate != null) this.state.strokeRate = r.strokeRate || null;
    if (r.strokeCount != null) {
      if (this.strokeBase == null) this.strokeBase = r.strokeCount;
      this.state.strokes = Math.max(0, r.strokeCount - this.strokeBase);
    }
    if (r.instPace != null) this.state.split500 = r.instPace > 0 && r.instPace < 1000 ? r.instPace : null;
    if (r.instPower != null) this.state.watts = r.instPower;
    if (r.heartRate) this.state.heartRate = r.heartRate;
  }

  async disconnect() {
    await super.disconnect();
    try { this.dev?.gatt?.disconnect(); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Simulator: test cues and plans without rowing. speed 10 = 10 simulated seconds per real second.
// ---------------------------------------------------------------------------
export class SimSource extends Source {
  constructor({ speed = 1, ...opts } = {}) {
    super(opts);
    this.speed = speed;
    this.name = speed > 1 ? `Simulator (${speed}x)` : 'Simulator';
  }

  _now() { return this.clock; }

  async connect() {
    this.clock = Date.now();
    this.t0 = this.clock;
    this.connected = true;
    this.log(`${this.name} connected`);
    this._startTicker(1000 / this.speed);
  }

  _update() {
    this.clock += 1000; // one simulated second per tick
    const el = (this.clock - this.t0) / 1000;
    const split = 125 + 8 * Math.sin(el / 40) + (Math.random() - 0.5) * 3;
    const v = 500 / split;
    this.state.distance += v;
    this.state.split500 = split;
    this.state.strokeRate = 23 + 3 * Math.sin(el / 55) + (Math.random() - 0.5);
    this.strokeAcc = (this.strokeAcc || 0) + this.state.strokeRate / 60;
    this.state.strokes = Math.floor(this.strokeAcc);
    this.state.watts = Math.round(2.8 * v ** 3);
    this.state.heartRate = Math.round(140 + 15 * Math.sin(el / 90));
  }
}

// ---------------------------------------------------------------------------
// Heart rate over Bluetooth (Galaxy Watch with "Heart for Bluetooth", chest straps, etc.)
// ---------------------------------------------------------------------------
export class HeartRateSource {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.listeners = new Set();
    this.bpm = null;
    this.at = 0;
  }
  onBpm(fn) { this.listeners.add(fn); }

  async connect() {
    if (!('bluetooth' in navigator)) throw new Error('Web Bluetooth not available. Use Chrome on Android or desktop.');
    const dev = await navigator.bluetooth.requestDevice({ filters: [{ services: ['heart_rate'] }] });
    dev.addEventListener('gattserverdisconnected', () => { this.log('Heart rate disconnected'); this.bpm = null; });
    const gatt = await dev.gatt.connect();
    const svc = await gatt.getPrimaryService('heart_rate');
    const ch = await svc.getCharacteristic('heart_rate_measurement');
    ch.addEventListener('characteristicvaluechanged', (e) => {
      this.bpm = parseHeartRate(e.target.value);
      this.at = Date.now();
      for (const fn of this.listeners) fn(this.bpm);
    });
    await ch.startNotifications();
    this.dev = dev;
    this.log('Heart rate connected: ' + (dev.name || 'unnamed'));
  }

  // Latest reading, or null if it's older than 5 seconds
  current() {
    return this.bpm != null && Date.now() - this.at < 5000 ? this.bpm : null;
  }
}
