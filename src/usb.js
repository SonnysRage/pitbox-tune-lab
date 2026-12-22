/* PitBox Tune Lab — read blackbox logs straight off a Betaflight flight controller over USB.
 * Talks MSP v2 (the protocol Betaflight Configurator uses) over WebUSB (Android Chrome) or Web Serial (desktop Chrome/Edge).
 * Also writes CLI patches through the Betaflight CLI (backs up with 'diff all', checks every line, then 'save').
 * Commands used: API_VERSION, FC_VARIANT, FC_VERSION, BOARD_INFO, NAME, DATAFLASH_SUMMARY, DATAFLASH_READ, DATAFLASH_ERASE, REBOOT (MSC).
 * GPL-3.0, part of PitBox Tune Lab. */
const FCUSB = (() => {
  const MSP = { API_VERSION: 1, FC_VARIANT: 2, FC_VERSION: 3, BOARD_INFO: 4, NAME: 10, REBOOT: 68, DATAFLASH_SUMMARY: 70, DATAFLASH_READ: 71, DATAFLASH_ERASE: 72 };
  // USB IDs used by Betaflight boards: STM32 VCP, AT32, APM32, GD32 / generic CDC
  const USB_FILTERS = [{ vendorId: 0x0483 }, { vendorId: 0x2e3c }, { vendorId: 0x314b }, { vendorId: 0x28e9 }, { classCode: 0x02 }];
  const isAndroid = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  const hasUSB = typeof navigator !== "undefined" && !!navigator.usb;
  const hasSerial = typeof navigator !== "undefined" && !!navigator.serial;
  const capUSB = () => typeof window !== "undefined" && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.PitboxUsb;
  const supported = () => !!capUSB() || hasUSB || hasSerial;

  // ---------- CRC + framing ----------
  function crc8dvb(crc, b) { crc ^= b; for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0xd5) & 0xff : (crc << 1) & 0xff; return crc; }
  function encodeV2(cmd, payload = new Uint8Array(0)) {
    const n = payload.length, f = new Uint8Array(9 + n);
    f[0] = 36; f[1] = 88; f[2] = 60; // "$X<"
    f[3] = 0; f[4] = cmd & 0xff; f[5] = cmd >> 8; f[6] = n & 0xff; f[7] = n >> 8; f.set(payload, 8);
    let c = 0; for (let i = 3; i < 8 + n; i++) c = crc8dvb(c, f[i]); f[8 + n] = c; return f;
  }
  // streaming parser for "$X>" / "$X!" replies (also accepts MSP v1 "$M>" replies)
  function Parser(onFrame) {
    let buf = new Uint8Array(0);
    const push = chunk => {
      const nb = new Uint8Array(buf.length + chunk.length); nb.set(buf); nb.set(chunk, buf.length); buf = nb;
      for (;;) {
        let s = -1; for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 36 && (buf[i + 1] === 88 || buf[i + 1] === 77)) { s = i; break; }
        if (s < 0) { buf = buf.length ? buf.slice(-1) : buf; return; }
        if (s > 0) buf = buf.slice(s);
        if (buf.length < 3) return;
        const v2 = buf[1] === 88, err = buf[2] === 33;
        if (buf[2] !== 62 && buf[2] !== 33) { buf = buf.slice(1); continue; }
        if (v2) {
          if (buf.length < 8) return;
          const cmd = buf[4] | buf[5] << 8, n = buf[6] | buf[7] << 8;
          if (buf.length < 9 + n) return;
          let c = 0; for (let i = 3; i < 8 + n; i++) c = crc8dvb(c, buf[i]);
          const ok = c === buf[8 + n], payload = buf.slice(8, 8 + n); buf = buf.slice(9 + n);
          if (ok) onFrame({ cmd, payload, err }); else onFrame({ cmd, payload: null, err: true, crc: true });
        } else {
          if (buf.length < 5) return;
          const n = buf[3], cmd = buf[4]; if (buf.length < 6 + n) return;
          let c = n ^ cmd; for (let i = 0; i < n; i++) c ^= buf[5 + i];
          const ok = c === buf[5 + n], payload = buf.slice(5, 5 + n); buf = buf.slice(6 + n);
          onFrame({ cmd, payload: ok ? payload : null, err: err || !ok, crc: !ok });
        }
      }
    };
    return { push };
  }

  // ---------- transports ----------
  async function openWebUSB() {
    const dev = await navigator.usb.requestDevice({ filters: USB_FILTERS });
    await dev.open();
    if (!dev.configuration) await dev.selectConfiguration(1);
    let dataIf = null, ctrlIf = null, epIn = null, epOut = null;
    for (const itf of dev.configuration.interfaces) {
      const alt = itf.alternates[0];
      if (alt.interfaceClass === 0x0a) { const i = alt.endpoints.find(e => e.direction === "in" && e.type === "bulk"), o = alt.endpoints.find(e => e.direction === "out" && e.type === "bulk"); if (i && o) { dataIf = itf.interfaceNumber; epIn = i.endpointNumber; epOut = o.endpointNumber; } }
      if (alt.interfaceClass === 0x02) ctrlIf = itf.interfaceNumber;
    }
    if (dataIf == null) throw new Error("This USB device doesn't look like a flight controller serial port.");
    if (ctrlIf != null) { try { await dev.claimInterface(ctrlIf); } catch (e) { ctrlIf = null; } }
    await dev.claimInterface(dataIf);
    if (ctrlIf != null) {
      try {
        // 115200 8N1, then raise DTR/RTS so the VCP starts talking
        const lc = new Uint8Array([0x00, 0xc2, 0x01, 0x00, 0, 0, 8]);
        await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x20, value: 0, index: ctrlIf }, lc);
        await dev.controlTransferOut({ requestType: "class", recipient: "interface", request: 0x22, value: 0x03, index: ctrlIf });
      } catch (e) {}
    }
    let closed = false, onData = null;
    (async () => {
      while (!closed) {
        try { const r = await dev.transferIn(epIn, 16384); if (r.data && r.data.byteLength && onData) onData(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)); }
        catch (e) { if (!closed) { closed = true; if (t.onClose) t.onClose(e); } }
      }
    })();
    const t = {
      kind: "usb", name: dev.productName || "USB device",
      write: async b => { await dev.transferOut(epOut, b); },
      set onData(f) { onData = f; },
      close: async () => { closed = true; try { await dev.releaseInterface(dataIf); } catch (e) {} try { await dev.close(); } catch (e) {} },
      onClose: null,
    };
    return t;
  }
  async function openSerial() {
    // no filter: list every serial port, like Betaflight Configurator (boards use many different USB IDs)
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: 115200, bufferSize: 65536 });
    let closed = false, onData = null; const reader = port.readable.getReader(), writer = port.writable.getWriter();
    (async () => {
      while (!closed) {
        try { const { value, done } = await reader.read(); if (done) break; if (value && onData) onData(value); }
        catch (e) { if (!closed) { closed = true; if (t.onClose) t.onClose(e); } break; }
      }
    })();
    const t = {
      kind: "serial", name: "Serial port",
      write: async b => { await writer.write(b); },
      set onData(f) { onData = f; },
      close: async () => { closed = true; try { await reader.cancel(); } catch (e) {} try { reader.releaseLock(); writer.releaseLock(); } catch (e) {} try { await port.close(); } catch (e) {} },
      onClose: null,
    };
    return t;
  }
  // Android app (APK): native USB bridge, because the app's WebView has no WebUSB
  const b64 = u => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  async function openCapacitor() {
    const P = capUSB();
    let info;
    try { info = await P.open(); }
    catch (e) { const err = new Error(e && e.message || "USB error"); if (e && e.code === "NOT_FOUND") err.name = "NotFoundError"; throw err; }
    let onData = null, closed = false; const subs = [];
    subs.push(await P.addListener("data", d => { if (onData && d && d.data) onData(unb64(d.data)); }));
    subs.push(await P.addListener("closed", () => { if (!closed) { closed = true; if (t.onClose) t.onClose(new Error("disconnected")); } }));
    const t = {
      kind: "app", name: info && info.name || "USB device",
      write: async b => { await P.write({ data: b64(b) }); },
      set onData(f) { onData = f; },
      close: async () => { closed = true; for (const s of subs) { try { await s.remove(); } catch (e) {} } try { await P.close(); } catch (e) {} },
      onClose: null,
    };
    return t;
  }
  // Android Chrome has WebUSB but no USB serial; desktop Chrome/Edge use Web Serial (the OS driver owns the port)
  async function openTransport(mode) {
    if (capUSB()) return openCapacitor();
    if (mode === "usb") { if (!hasUSB) throw new Error("This browser has no WebUSB."); return openWebUSB(); }
    if (mode === "serial") { if (!hasSerial) throw new Error("This browser has no Web Serial."); return openSerial(); }
    if (hasUSB && (isAndroid || !hasSerial)) return openWebUSB(); if (hasSerial) return openSerial(); throw new Error("This browser can't talk to USB devices. Use Chrome or Edge.");
  }

  // ---------- MSP client ----------
  function Client(transport) {
    const waiters = []; // {cmd, resolve, reject, timer}
    const parser = Parser(fr => { const i = waiters.findIndex(w => w.cmd === fr.cmd && (!w.match || !fr.payload || w.match(fr.payload))); if (i < 0) return; const w = waiters.splice(i, 1)[0]; clearTimeout(w.timer); if (fr.err) w.reject(new Error(fr.crc ? "Checksum error" : `The flight controller rejected command ${fr.cmd}`)); else w.resolve(fr.payload); });
    transport.onData = d => parser.push(d);
    let chain = Promise.resolve();
    // send without queueing behind other requests (used to keep several flash reads in flight)
    function direct(cmd, payload, timeout, match) {
      return new Promise((resolve, reject) => {
        const w = { cmd, match, resolve, reject, timer: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(new Error("timeout")); }, timeout) };
        waiters.push(w); transport.write(encodeV2(cmd, payload)).catch(e => { clearTimeout(w.timer); const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(e); });
      });
    }
    function request(cmd, payload, timeout = 1500) {
      const run = () => new Promise((resolve, reject) => {
        const w = { cmd, resolve, reject, timer: setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(new Error("timeout")); }, timeout) };
        waiters.push(w); transport.write(encodeV2(cmd, payload)).catch(e => { clearTimeout(w.timer); const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(e); });
      });
      const p = chain.then(run, run); chain = p.catch(() => {}); return p;
    }
    async function retry(cmd, payload, tries = 4, timeout = 1500) { let last; for (let k = 0; k < tries; k++) { try { return await request(cmd, payload, timeout); } catch (e) { last = e; if (!/timeout|Checksum/.test(e.message)) throw e; } } throw last; }
    const str = p => new TextDecoder().decode(p).replace(/\0+$/, "");
    async function info() {
      const api = await retry(MSP.API_VERSION, undefined, 6, 800);
      const variant = str(await retry(MSP.FC_VARIANT));
      const ver = await retry(MSP.FC_VERSION);
      let board = "", name = "";
      try { const b = await retry(MSP.BOARD_INFO); board = str(b.slice(0, 4)); const nm = boardName(b); if (nm) board = nm; } catch (e) {}
      try { name = str(await retry(MSP.NAME)); } catch (e) {}
      return { api: `${api[1]}.${api[2]}`, variant, version: `${ver[0] >= 20 && ver[0] < 100 ? 2000 + ver[0] : ver[0]}.${ver[1]}.${ver[2]}`, board, name };
    }
    // BOARD_INFO: id[4], hwRev u16, boardType u8, targetCaps u8, targetNameLen u8, targetName, boardNameLen u8, boardName, ...
    function boardName(b) { try { let o = 8; const tl = b[o++]; o += tl; const bl = b[o++]; return new TextDecoder().decode(b.slice(o, o + bl)); } catch (e) { return ""; } }
    async function summary() {
      const p = await retry(MSP.DATAFLASH_SUMMARY); const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
      if (p.length < 13) return { supported: false };
      return { ready: !!(p[0] & 1), supported: !!(p[0] & 2), sectors: v.getUint32(1, true), total: v.getUint32(5, true), used: v.getUint32(9, true) };
    }
    async function readChunk(addr, size) {
      const q = new Uint8Array(7), dv = new DataView(q.buffer); dv.setUint32(0, addr, true); dv.setUint16(4, size, true); q[6] = 0; // no compression
      let p, a, n, comp;
      for (let k = 0; ; k++) { // a late reply to an earlier retry can arrive first: ask again until the address matches
        p = await retry(MSP.DATAFLASH_READ, q, 5, 2500); const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
        a = v.getUint32(0, true); n = v.getUint16(4, true); comp = p[6];
        if (a === addr) break; if (k >= 4) throw new Error("Flash read kept coming back for the wrong address");
      }
      if (comp !== 0) throw new Error("Compressed flash reads aren't supported");
      return p.slice(7, 7 + n);
    }
    // one flash read, matched to its reply by address so several can be in flight at once
    async function pipedRead(addr, size) {
      const q = new Uint8Array(7), dv = new DataView(q.buffer); dv.setUint32(0, addr, true); dv.setUint16(4, size, true);
      const match = p => p.length >= 7 && new DataView(p.buffer, p.byteOffset, p.byteLength).getUint32(0, true) === addr;
      let last; for (let k = 0; k < 6; k++) {
        try { const p = await direct(MSP.DATAFLASH_READ, q, 3000, match); if (p[6] !== 0) throw new Error("Compressed flash reads aren't supported"); const n = new DataView(p.buffer, p.byteOffset, p.byteLength).getUint16(4, true); return p.slice(7, 7 + n); }
        catch (e) { last = e; if (!/timeout|Checksum/.test(e.message)) throw e; }
      }
      throw last;
    }
    async function download(used, { onProgress, signal, chunk = 4096, depth = 4 } = {}) {
      const out = new Uint8Array(used); const t0 = performance.now();
      const prog = a => { if (onProgress) { const s = (performance.now() - t0) / 1000; onProgress(a / used, a / Math.max(s, 0.001), a); } };
      // first read tells us how much the flight controller sends per reply
      const first = await readChunk(0, Math.min(chunk, used)); if (!first.length) return new Uint8Array(0);
      out.set(first.slice(0, used), 0); let addr = first.length; const L = first.length; prog(addr);
      const inflight = new Map(); let next = addr;
      try {
        while (addr < used) {
          if (signal && signal.aborted) throw new Error("Download cancelled");
          while (inflight.size < depth && next < used) { const a = next, p = pipedRead(a, Math.min(L, used - a)); p.catch(() => {}); inflight.set(a, p); next += L; }
          const d = await inflight.get(addr); inflight.delete(addr);
          if (!d.length) break;
          out.set(d.slice(0, used - addr), addr);
          const expect = Math.min(L, used - addr);
          addr += d.length; prog(Math.min(addr, used));
          if (d.length !== expect) { // short reply: drop the pipeline and carry on from where it really got to
            await Promise.allSettled([...inflight.values()]); inflight.clear(); next = addr;
          }
        }
      } finally { if (inflight.size) await Promise.allSettled([...inflight.values()]); }
      return out.slice(0, Math.min(addr, used));
    }
    async function erase(onWait) {
      await retry(MSP.DATAFLASH_ERASE, undefined, 2, 3000);
      const t0 = performance.now();
      for (;;) { await new Promise(r => setTimeout(r, 1000)); let s = null; try { s = await request(MSP.DATAFLASH_SUMMARY, undefined, 1500); } catch (e) { if (onWait) onWait((performance.now() - t0) / 1000); continue; } const ready = s[0] & 1, used = new DataView(s.buffer, s.byteOffset).getUint32(9, true); if (onWait) onWait((performance.now() - t0) / 1000); if (ready && used === 0) return; if (performance.now() - t0 > 180000) throw new Error("Erase is taking too long"); }
    }
    async function rebootMSC() { try { await request(MSP.REBOOT, new Uint8Array([2]), 1500); } catch (e) { if (!/timeout/.test(e.message)) throw e; } }
    return { request, info, summary, download, erase, rebootMSC, close: () => transport.close() };
  }


  // ---------- Betaflight CLI (text mode) ----------
  // After '#' the flight controller drops MSP and talks plain text until 'exit' (reboot, nothing saved) or 'save' (write to flash, reboot).
  function Cli(transport) {
    let buf = "", last = 0, waiter = null; const dec = new TextDecoder();
    transport.onData = d => { buf += dec.decode(d, { stream: true }); last = performance.now(); if (waiter) waiter(); };
    const atPrompt = () => /\n# $/.test(buf) || buf === "# ";
    function waitPrompt(timeout) {
      return new Promise((resolve, reject) => {
        const t0 = performance.now(); let tm = null;
        const check = () => {
          if (atPrompt() && performance.now() - last >= 120) { clearInterval(tm); waiter = null; resolve(); return; }
          if (performance.now() - t0 > timeout) { clearInterval(tm); waiter = null; reject(new Error("timeout")); }
        };
        waiter = () => {}; tm = setInterval(check, 40);
      });
    }
    const enc = new TextEncoder();
    async function enter() {
      buf = ""; await transport.write(enc.encode("#"));
      try { await waitPrompt(3000); } catch (e) { buf = ""; await transport.write(enc.encode("\r\n")); await waitPrompt(3000); }
      if (!/CLI|# $/.test(buf)) throw new Error("The flight controller didn't open its CLI.");
    }
    // run one command and return what it printed (without the echo and the prompt)
    async function run(line, timeout = 4000) {
      buf = ""; await transport.write(enc.encode(line + "\n")); await waitPrompt(timeout);
      let out = buf.replace(/\r/g, "").replace(/\n?# $/, "");
      const nl = out.indexOf("\n"); if (nl >= 0 && out.slice(0, nl).trim() === line.trim()) out = out.slice(nl + 1); else if (out.trim() === line.trim()) out = "";
      return out;
    }
    const isError = out => /###\s*ERROR|^\s*(ERROR|Invalid|Parse error|Unknown command)/im.test(out);
    async function get(name) {
      const out = await run("get " + name);
      const m = out.match(new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*=\\s*(.*)$", "m"));
      return m ? m[1].trim() : null;
    }
    async function finish(cmd) { buf = ""; let sent = true; try { await transport.write(enc.encode(cmd + "\n")); } catch (e) { sent = false; } await new Promise(r => setTimeout(r, 1500)); const out = buf; try { await transport.close(); } catch (e) {} return { sent, out }; }
    // "saved" only when the flight controller says so: Betaflight prints "# saving" after writing its flash. It can also refuse and stay in the CLI.
    async function save() {
      const { sent, out } = await finish("save");
      if (/^#?\s*saving/im.test(out)) return "saved";
      return !sent || isError(out) || /PLEASE FIX/i.test(out) ? "failed" : "unknown";
    }
    return { enter, run, get, isError, save, exit: () => finish("exit"), close: () => transport.close() };
  }

  async function connect(mode) { const t = await openTransport(mode); try { return { client: Client(t), transport: t }; } catch (e) { await t.close(); throw e; } }
  return { supported, isAndroid, hasUSB, hasSerial, connect, Client, Cli, encodeV2, Parser, MSP };
})();
if (typeof module !== "undefined") module.exports = FCUSB;
