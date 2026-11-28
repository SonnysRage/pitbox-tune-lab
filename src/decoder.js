/* ============================================================
 * Blackbox (.bbl / .bfl) decoder — Betaflight / Cleanflight
 * Based on the Betaflight blackbox log format and the decoder in
 * Betaflight Blackbox Explorer (https://github.com/betaflight/blackbox-log-viewer,
 * GPL-3.0). This file is distributed under GPL-3.0.
 * Output: per-log { header, fields, frames (columnar Float32Array), events }
 * ============================================================ */
const BBL = (() => {
  const LOG_START = "H Product:Blackbox flight data recorder by Nicholas Sherlock";
  const MAX_FRAME_LEN = 256;
  const MAX_TIME_JUMP = 10 * 1000000;
  const MAX_ITER_JUMP = 500 * 10;

  // Predictors
  const P_0 = 0, P_PREV = 1, P_STRAIGHT = 2, P_AVG2 = 3, P_MINTHR = 4, P_MOTOR0 = 5,
    P_INC = 6, P_HOME = 7, P_1500 = 8, P_VBATREF = 9, P_LASTTIME = 10, P_MINMOTOR = 11, P_HOME1 = 256;
  // Encodings
  const E_SVB = 0, E_UVB = 1, E_NEG14 = 3, E_TAG8_8SVB = 6, E_TAG2_3S32 = 7, E_TAG8_4S16 = 8, E_NULL = 9, E_TAG2_3SVAR = 10;

  const sx = (v, bits) => { const s = 32 - bits; return (v << s) >> s; };

  class Stream {
    constructor(u8, start, end) { this.d = u8; this.pos = start; this.end = end; this.eof = false; }
    byte() { if (this.pos < this.end) return this.d[this.pos++]; this.eof = true; return -1; }
    uvb() {
      let result = 0, shift = 0;
      for (let i = 0; i < 5; i++) {
        const b = this.byte();
        if (b < 0) return 0;
        result |= (b & 0x7f) << shift;
        if (b < 128) return result >>> 0;
        shift += 7;
      }
      return 0;
    }
    svb() { const u = this.uvb(); return (u >>> 1) ^ -(u & 1); }
    s16() { const a = this.byte(), b = this.byte(); return sx(a | (b << 8), 16); }
    s8() { return sx(this.byte(), 8); }
    u32() { const a = this.byte(), b = this.byte(), c = this.byte(), d = this.byte(); return (a | (b << 8) | (c << 16) | (d << 24)) >>> 0; }
    tag2_3s32(v) {
      let lead = this.byte();
      switch (lead >> 6) {
        case 0: v[0] = sx((lead >> 4) & 3, 2); v[1] = sx((lead >> 2) & 3, 2); v[2] = sx(lead & 3, 2); break;
        case 1: v[0] = sx(lead & 15, 4); lead = this.byte(); v[1] = sx(lead >> 4, 4); v[2] = sx(lead & 15, 4); break;
        case 2: v[0] = sx(lead & 63, 6); lead = this.byte(); v[1] = sx(lead & 63, 6); lead = this.byte(); v[2] = sx(lead & 63, 6); break;
        case 3:
          for (let i = 0; i < 3; i++) {
            switch (lead & 3) {
              case 0: v[i] = sx(this.byte(), 8); break;
              case 1: { const a = this.byte(), b = this.byte(); v[i] = sx(a | (b << 8), 16); break; }
              case 2: { const a = this.byte(), b = this.byte(), c = this.byte(); v[i] = sx(a | (b << 8) | (c << 16), 24); break; }
              case 3: { const a = this.byte(), b = this.byte(), c = this.byte(), d = this.byte(); v[i] = a | (b << 8) | (c << 16) | (d << 24); break; }
            }
            lead >>= 2;
          }
      }
    }
    tag2_3svar(v) {
      let lead = this.byte(), l2, l3;
      switch (lead >> 6) {
        case 0: v[0] = sx((lead >> 4) & 3, 2); v[1] = sx((lead >> 2) & 3, 2); v[2] = sx(lead & 3, 2); break;
        case 1: v[0] = sx((lead & 0x3e) >> 1, 5); l2 = this.byte(); v[1] = sx(((lead & 1) << 4) | ((l2 & 0xf0) >> 4), 5); v[2] = sx(l2 & 15, 4); break;
        case 2: l2 = this.byte(); l3 = this.byte();
          v[0] = sx(((lead & 0x3f) << 2) | ((l2 & 0xc0) >> 6), 8);
          v[1] = sx(((l2 & 0x3f) << 1) | (l3 >> 7), 7);
          v[2] = sx(l3 & 0x7f, 7); break;
        case 3: this.pos--; this.tag2_3s32(v); break; // same layout as 32-bit variant
      }
    }
    tag8_4s16(v, ver) {
      let sel = this.byte();
      if (ver < 2) {
        for (let i = 0; i < 4; i++) {
          switch (sel & 3) {
            case 0: v[i] = 0; break;
            case 1: { const c = this.byte(); v[i] = sx(c & 15, 4); i++; sel >>= 2; v[i] = sx(c >> 4, 4); break; }
            case 2: v[i] = sx(this.byte(), 8); break;
            case 3: { const a = this.byte(), b = this.byte(); v[i] = sx(a | (b << 8), 16); break; }
          }
          sel >>= 2;
        }
        return;
      }
      let nib = 0, buf = 0;
      for (let i = 0; i < 4; i++) {
        switch (sel & 3) {
          case 0: v[i] = 0; break;
          case 1: if (nib === 0) { buf = this.byte(); v[i] = sx(buf >> 4, 4); nib = 1; } else { v[i] = sx(buf & 15, 4); nib = 0; } break;
          case 2: if (nib === 0) v[i] = sx(this.byte(), 8); else { let c = (buf & 15) << 4; buf = this.byte(); c |= buf >> 4; v[i] = sx(c, 8); } break;
          case 3: if (nib === 0) { const a = this.byte(), b = this.byte(); v[i] = sx((a << 8) | b, 16); }
            else { const a = this.byte(), b = this.byte(); v[i] = sx(((buf & 15) << 12) | (a << 4) | (b >> 4), 16); buf = b; } break;
        }
        sel >>= 2;
      }
    }
    tag8_8svb(v, n) {
      if (n === 1) { v[0] = this.svb(); return; }
      let h = this.byte();
      for (let i = 0; i < 8; i++, h >>= 1) v[i] = (h & 1) ? this.svb() : 0;
    }
  }

  function hexToFloat(s) {
    const n = parseInt(s, 16); const b = new ArrayBuffer(4); new DataView(b).setUint32(0, n >>> 0); return new DataView(b).getFloat32(0);
  }
  const csv = s => s.split(",").map(x => parseInt(x, 10));

  /** Find the start offsets of every log inside a file */
  function findLogs(u8) {
    const sig = Array.from(LOG_START, c => c.charCodeAt(0));
    const out = [];
    outer: for (let i = 0; i <= u8.length - sig.length; i++) {
      if (u8[i] !== 72) continue;
      for (let j = 1; j < sig.length; j++) if (u8[i + j] !== sig[j]) continue outer;
      out.push(i);
      i += sig.length;
    }
    return out.map((s, k) => ({ start: s, end: k + 1 < out.length ? out[k + 1] : u8.length }));
  }

  function parseHeader(st) {
    const h = { raw: {}, defs: {}, dataVersion: 2, frameIntervalI: 32, pNum: 1, pDenom: 1, minthrottle: 1150, motorOutput: [1150, 1850], vbatref: 4095, gyroScale: 1 };
    const td = new TextDecoder("latin1");
    while (st.pos < st.end) {
      const c = st.d[st.pos];
      if (c !== 72 /* H */) break;
      if (st.d[st.pos + 1] !== 32) { st.pos++; continue; }
      let e = st.pos + 2; while (e < st.end && st.d[e] !== 10 && e - st.pos < 1024) e++;
      const line = td.decode(st.d.subarray(st.pos + 2, e));
      st.pos = e + 1;
      const k = line.indexOf(":"); if (k < 0) continue;
      const name = line.slice(0, k), val = line.slice(k + 1);
      h.raw[name] = val;
      const m = name.match(/^Field (.) (.+)$/);
      if (m) {
        const d = h.defs[m[1]] || (h.defs[m[1]] = { name: [], predictor: [], encoding: [], signed: [] });
        if (m[2] === "name") d.name = val.split(",");
        else if (m[2] === "predictor") d.predictor = csv(val);
        else if (m[2] === "encoding") d.encoding = csv(val);
        else if (m[2] === "signed") d.signed = csv(val);
        continue;
      }
      switch (name) {
        case "Data version": h.dataVersion = parseInt(val, 10); break;
        case "I interval": h.frameIntervalI = Math.max(1, parseInt(val, 10)); break;
        case "P interval": { const s = val.indexOf("/"); if (s < 0) { h.pNum = 1; h.pDenom = parseInt(val, 10); } else { h.pNum = parseInt(val, 10); h.pDenom = parseInt(val.slice(s + 1), 10); } break; }
        case "minthrottle": h.minthrottle = parseInt(val, 10); h.motorOutput[0] = h.minthrottle; break;
        case "maxthrottle": h.motorOutput[1] = parseInt(val, 10); break;
        case "motorOutput": { const v = csv(val); h.motorOutput = [v[0], v.length > 1 ? v[1] : h.motorOutput[1]]; break; }
        case "vbatref": h.vbatref = parseInt(val, 10); break;
        case "gyro.scale": case "gyro_scale": h.gyroScale = hexToFloat(val); break;
      }
    }
    // Field defs: P frames share names with I
    if (!h.defs.I || !h.defs.I.name.length) throw new Error("Log header is missing I-frame field definitions (corrupt or unsupported log)");
    if (h.defs.P) h.defs.P.name = h.defs.I.name;
    for (const k in h.defs) {
      const d = h.defs[k]; d.count = d.name.length; d.idx = {}; d.name.forEach((n, i) => d.idx[n] = i);
    }
    const G = h.defs.G;
    if (G) for (let i = 1; i < G.count; i++) if (G.predictor[i - 1] === P_HOME && G.predictor[i] === P_HOME) G.predictor[i] = P_HOME1;
    // Firmware
    const fw = h.raw["Firmware revision"] || "";
    const mm = /(Betaflight|Cleanflight|INAV|EmuFlight|Rotorflight|Butterflight)\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(fw);
    h.firmware = mm ? { name: mm[1], major: +mm[2], minor: +mm[3], patch: +(mm[4] || 0), str: `${mm[2]}.${mm[3]}.${mm[4] || 0}` } : { name: h.raw["Firmware type"] || "Unknown", major: 0, minor: 0, patch: 0, str: "?" };
    // Legacy gyro scale (pre-3.x firmware logs gyro scale as rad/us)
    return h;
  }

  /** Decode one log. onProgress(fraction) optional. */
  function decodeLog(u8, range, opts = {}) {
    const st = new Stream(u8, range.start, range.end);
    const h = parseHeader(st);
    const I = h.defs.I, P = h.defs.P, S = h.defs.S, G = h.defs.G, H = h.defs.H;
    const N = I.count;
    const ITER = 0, TIME = 1;
    const motor0 = I.idx["motor[0]"];

    // Output buffers (grow dynamically)
    let cap = 65536, rows = 0;
    let cols = Array.from({ length: N }, () => new Float64Array(cap));
    const slowIdx = S ? S.idx : {};
    const flightModeCol = new Float64Array(cap); // last slow flightModeFlags per row
    let slowFlight = 0;

    const ring = [new Int32Array(N), new Int32Array(N), new Int32Array(N)];
    let cur = ring[0], prev = null, prev2 = null;
    let lastIter = -1, lastTime = -1, valid = false, lastSkipped = 0;
    const lastSlow = S ? new Int32Array(S.count) : null;
    const lastGPS = G ? new Int32Array(G.count) : null;
    const gpsHome = [H ? new Int32Array(H.count) : null, H ? new Int32Array(H.count) : null];
    let homeValid = false;
    const events = [];
    const stats = { corrupt: 0, desync: 0, I: 0, P: 0, S: 0, G: 0, E: 0 };
    const vals = new Int32Array(8);

    const shouldHave = i => ((i % h.frameIntervalI) + h.pNum - 1) % h.pDenom < h.pNum;
    const skippedFrames = () => { if (lastIter < 0) return 0; let c = 0; for (let i = lastIter + 1; !shouldHave(i) && c < 10000; i++) c++; return c; };

    function predict(idx, pred, v, cur, prev, prev2) {
      switch (pred) {
        case P_0: return v | 0;
        case P_PREV: return prev ? (v + prev[idx]) | 0 : v | 0;
        case P_STRAIGHT: return prev ? (v + 2 * prev[idx] - prev2[idx]) | 0 : v | 0;
        case P_AVG2: return prev ? (v + Math.trunc((prev[idx] + prev2[idx]) / 2)) | 0 : v | 0;
        case P_MINTHR: return (v + h.minthrottle) | 0;
        case P_MINMOTOR: return (v + h.motorOutput[0]) | 0;
        case P_MOTOR0: return (v + cur[motor0]) | 0;
        case P_1500: return (v + 1500) | 0;
        case P_VBATREF: return (v + h.vbatref) | 0;
        case P_LASTTIME: return (v + (prev ? prev[TIME] : 0)) | 0;
        case P_HOME: return H ? (v + gpsHome[1][H.idx["GPS_home[0]"]]) | 0 : v | 0;
        case P_HOME1: return H ? (v + gpsHome[1][H.idx["GPS_home[1]"]]) | 0 : v | 0;
        default: return v | 0;
      }
    }

    function parseFrame(def, cur, prev, prev2, skipped) {
      const pr = def.predictor, en = def.encoding, n = def.count;
      let i = 0;
      while (i < n) {
        if (pr[i] === P_INC) { cur[i] = (skipped + 1 + (prev ? prev[i] : 0)) | 0; i++; continue; }
        switch (en[i]) {
          case E_SVB: cur[i] = predict(i, pr[i], st.svb(), cur, prev, prev2); i++; break;
          case E_UVB: cur[i] = predict(i, pr[i], st.uvb(), cur, prev, prev2); i++; break;
          case E_NEG14: cur[i] = predict(i, pr[i], -sx(st.uvb(), 14), cur, prev, prev2); i++; break;
          case E_TAG8_4S16: st.tag8_4s16(vals, h.dataVersion); for (let j = 0; j < 4; j++, i++) cur[i] = predict(i, pr[i], vals[j], cur, prev, prev2); break;
          case E_TAG2_3S32: st.tag2_3s32(vals); for (let j = 0; j < 3; j++, i++) cur[i] = predict(i, pr[i], vals[j], cur, prev, prev2); break;
          case E_TAG2_3SVAR: st.tag2_3svar(vals); for (let j = 0; j < 3; j++, i++) cur[i] = predict(i, pr[i], vals[j], cur, prev, prev2); break;
          case E_TAG8_8SVB: {
            let j = i + 1; for (; j < i + 8 && j < n; j++) if (en[j] !== E_TAG8_8SVB) break;
            const g = j - i; st.tag8_8svb(vals, g);
            for (let k = 0; k < g; k++, i++) cur[i] = predict(i, pr[i], vals[k], cur, prev, prev2);
            break;
          }
          case E_NULL: cur[i] = predict(i, pr[i], 0, cur, prev, prev2); i++; break;
          default: throw new Error("Unsupported field encoding " + en[i]);
        }
      }
    }

    function pushRow(frame) {
      if (rows >= cap) {
        cap *= 2;
        cols = cols.map(c => { const n = new Float64Array(cap); n.set(c); return n; });
        const f = new Float64Array(cap); f.set(flightModeColRef.subarray(0, rows)); flightModeColRef = f;
      }
      for (let i = 0; i < N; i++) cols[i][rows] = frame[i];
      flightModeColRef[rows] = slowFlight;
      rows++;
    }
    let flightModeColRef = flightModeCol;

    function rotateRing() { cur = cur === ring[0] ? ring[1] : cur === ring[1] ? ring[2] : ring[0]; }

    function parseEvent() {
      const t = st.byte();
      const ev = { type: t };
      switch (t) {
        case 0: ev.name = "SYNC_BEEP"; ev.time = st.uvb(); break;
        case 13: ev.name = "INFLIGHT_ADJUSTMENT"; { const f = st.byte(); ev.func = f & 127; ev.value = f < 128 ? st.svb() : st.u32(); } break;
        case 14: ev.name = "LOGGING_RESUME"; ev.iter = st.uvb(); ev.time = st.uvb(); break;
        case 15: ev.name = "DISARM"; ev.reason = st.uvb(); break;
        case 30: ev.name = "FLIGHT_MODE"; ev.newFlags = st.uvb(); ev.lastFlags = st.uvb(); break;
        case 255: {
          let s = ""; for (let i = 0; i < 11; i++) s += String.fromCharCode(st.byte());
          if (s === "End of log\0") { ev.name = "LOG_END"; st.end = st.pos; } else return null;
          break;
        }
        default: return null;
      }
      return ev;
    }

    const types = { I: 1, P: 1, S: 1, G: 1, H: 1, E: 1 };
    let lastType = null, frameStart = 0, prematureEof = false, pendingEvent = null;
    const total = range.end - range.start;
    let nextProg = 0;

    while (true) {
      const b = st.byte();
      const cmd = b < 0 ? null : String.fromCharCode(b);
      if (lastType) {
        const size = st.pos - frameStart;
        const looksComplete = (cmd && types[cmd]) || (!prematureEof && cmd === null);
        if (size <= MAX_FRAME_LEN && looksComplete) {
          // complete the frame
          if (lastType === "I") {
            let accept = true;
            if (lastIter !== -1) accept = cur[ITER] >= lastIter && cur[ITER] < lastIter + MAX_ITER_JUMP && cur[TIME] >= lastTime && cur[TIME] < lastTime + MAX_TIME_JUMP;
            if (accept) { lastIter = cur[ITER]; lastTime = cur[TIME]; valid = true; pushRow(cur); stats.I++; }
            else { valid = false; stats.desync++; }
            prev = cur; prev2 = cur; rotateRing();
          } else if (lastType === "P") {
            if (valid && (cur[TIME] > lastTime + MAX_TIME_JUMP || cur[ITER] > lastIter + MAX_ITER_JUMP)) valid = false;
            if (valid) {
              lastIter = cur[ITER]; lastTime = cur[TIME]; pushRow(cur); stats.P++;
              prev2 = prev; prev = cur; rotateRing();
            } else stats.desync++;
          } else if (lastType === "S") { if (S && slowIdx.flightModeFlags !== undefined) slowFlight = lastSlow[slowIdx.flightModeFlags]; stats.S++; }
          else if (lastType === "H") { if (H) { gpsHome[1].set(gpsHome[0]); homeValid = true; } }
          else if (lastType === "G") { stats.G++; }
          else if (lastType === "E") {
            if (pendingEvent) {
              stats.E++;
              if (pendingEvent.name === "LOGGING_RESUME") { lastIter = pendingEvent.iter; lastTime = pendingEvent.time; }
              pendingEvent.atTime = lastTime; events.push(pendingEvent);
            }
          }
        } else {
          valid = false; stats.corrupt++;
          st.pos = frameStart + 1; st.eof = false; lastType = null; prematureEof = false;
          continue;
        }
      }
      if (cmd === null) break;
      frameStart = st.pos - 1;
      if (opts.onProgress && frameStart - range.start > nextProg) { nextProg += total / 50; opts.onProgress((frameStart - range.start) / total); }
      if (types[cmd] && (cmd === "E" || h.defs[cmd])) {
        lastType = cmd;
        switch (cmd) {
          case "I": parseFrame(I, cur, prev, null, 0); break;
          case "P": lastSkipped = skippedFrames(); if (!prev) { /* need an I frame first */ parseFrame(P, cur, null, null, lastSkipped); valid = false; } else parseFrame(P, cur, prev, prev2, lastSkipped); break;
          case "S": parseFrame(S, lastSlow, null, null, 0); break;
          case "G": parseFrame(G, lastGPS, null, null, 0); break;
          case "H": parseFrame(H, gpsHome[0], null, null, 0); break;
          case "E": pendingEvent = parseEvent(); break;
        }
        if (st.eof) prematureEof = true;
      } else { valid = false; lastType = null; }
    }

    const fields = {};
    I.name.forEach((n, i) => fields[n] = cols[i].subarray(0, rows));
    fields.__flightMode = flightModeColRef.subarray(0, rows);
    return { header: h, fields, names: I.name.slice(), rows, events, stats };
  }

  function decodeFile(buffer, opts = {}) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const ranges = findLogs(u8);
    return { ranges, decode: (i, o) => decodeLog(u8, ranges[i], o || opts), peek: i => { const st = new Stream(u8, ranges[i].start, ranges[i].end); return parseHeader(st); } };
  }

  return { decodeFile, findLogs, decodeLog };
})();
if (typeof module !== "undefined") module.exports = BBL;
