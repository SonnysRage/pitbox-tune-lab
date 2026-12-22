/* ============================================================
 * Analysis engine: signals, spectra, step response, diagnostics
 * ============================================================ */
const AN = (() => {
  // ---------- FFT (radix-2, in place) ----------
  const twCache = {};
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    let tw = twCache[n];
    if (!tw) { tw = { c: new Float64Array(n / 2), s: new Float64Array(n / 2) }; for (let i = 0; i < n / 2; i++) { tw.c[i] = Math.cos(-2 * Math.PI * i / n); tw.s[i] = Math.sin(-2 * Math.PI * i / n); } twCache[n] = tw; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * tw.c[k] - im[b] * tw.s[k];
          const ti = re[b] * tw.s[k] + im[b] * tw.c[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  function ifft(re, im) { for (let i = 0; i < im.length; i++) im[i] = -im[i]; fft(re, im); const n = re.length; for (let i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; } }
  const nextPow2 = n => { let p = 1; while (p < n) p <<= 1; return p; };
  const hann = n => { const w = new Float64Array(n); for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)); return w; };

  // ---------- small stats helpers ----------
  const mean = (a, s = 0, e = a.length) => { let t = 0; for (let i = s; i < e; i++) t += a[i]; return t / Math.max(1, e - s); };
  const rms = (a, s = 0, e = a.length) => { let t = 0; for (let i = s; i < e; i++) t += a[i] * a[i]; return Math.sqrt(t / Math.max(1, e - s)); };
  const median = a => { const b = Float64Array.from(a).sort(); return b.length ? b[b.length >> 1] : 0; };
  const pct = (a, p) => { const b = Float64Array.from(a).sort(); return b.length ? b[Math.min(b.length - 1, Math.floor(p * b.length))] : 0; };
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // ---------- rates (used only when setpoint isn't logged) ----------
  function rcToRate(rc, axis, cfg) {
    let rcf = rc / 500, ab = Math.abs(rcf);
    const rcRate = (cfg.rc_rates[axis] || 100), rate = (cfg.rates[axis] || 0), expo = (cfg.rc_expo[axis] || 0);
    if (cfg.rates_type === 3) { // ACTUAL
      const e = expo / 100; const expof = ab * (Math.pow(rcf, 5) * e + rcf * (1 - e));
      const center = rcRate * 10, move = Math.max(0, rate * 10 - center);
      return rcf * center + move * expof;
    }
    if (expo) { const e = expo / 100; rcf = rcf * Math.pow(ab, 3) * e + rcf * (1 - e); }
    let r = rcRate / 100; if (r > 2) r += 14.54 * (r - 2);
    let ang = 200 * r * rcf;
    if (rate) ang *= 1 / clamp(1 - ab * rate / 100, 0.01, 1);
    return ang;
  }

  // ---------- Build a normalized "Flight" ----------
  function buildFlight(log) {
    const h = log.header, F = log.fields, raw = h.raw, n = log.rows;
    const num = k => raw[k] !== undefined ? parseFloat(raw[k]) : undefined;
    const arr = k => raw[k] !== undefined ? raw[k].split(",").map(Number) : undefined;
    const fwv = h.firmware.major * 10000 + h.firmware.minor * 100 + h.firmware.patch;
    const isBF = /betaflight|cleanflight|butterflight/i.test(h.firmware.name) || /Cleanflight/.test(raw["Firmware type"] || "");

    const time = F.time; const t0 = time[0];
    const t = new Float64Array(n); for (let i = 0; i < n; i++) t[i] = (time[i] - t0) / 1e6;
    // sample rate from median dt
    const dts = []; for (let i = 1; i < n; i += Math.max(1, Math.floor(n / 4000))) { const d = t[i] - t[i - 1]; if (d > 0) dts.push(d); }
    const dt = median(dts) || 0.001; const fs = 1 / dt;

    const gs = h.gyroScale && isFinite(h.gyroScale) && h.gyroScale > 0 ? h.gyroScale : 1;
    const ax = [0, 1, 2];
    const get = (k, s = 1) => F[k] ? (s === 1 ? F[k] : F[k].map(v => v * s)) : null;
    const gyro = ax.map(a => get(`gyroADC[${a}]`, gs));

    // Unfiltered gyro
    let gyroUnfilt = null, unfiltSource = null;
    if (F["gyroUnfilt[0]"]) { gyroUnfilt = ax.map(a => get(`gyroUnfilt[${a}]`, gs)); unfiltSource = "gyroUnfilt"; }
    else if (F["debug[0]"]) {
      const dm = num("debug_mode");
      const gyroScaledIdx = (h.firmware.major > 3 || (h.firmware.major === 3 && h.firmware.minor >= 3)) ? 6 : 8;
      const before2025 = h.firmware.major < 2025;
      if (isBF && dm === gyroScaledIdx && before2025) {
        gyroUnfilt = ax.map(a => {
          const d = F[`debug[${a}]`]; const g = gyro[a];
          // auto-scale debug vs gyro (regression)
          let sdg = 0, sdd = 0; for (let i = 0; i < n; i += 4) { sdg += d[i] * g[i]; sdd += d[i] * d[i]; }
          let k = sdd > 0 ? sdg / sdd : 1; if (!(k > 0.5 && k < 2)) k = k > 0 ? k : 1; else k = 1;
          return k === 1 ? d : d.map(v => v * k);
        });
        unfiltSource = h.firmware.major === 3 && h.firmware.minor < 3 ? "debug (NOTCH)" : "debug (GYRO_SCALED)";
      }
    }

    // Setpoint
    let setpoint, spSource;
    if (F["setpoint[0]"]) { setpoint = ax.map(a => F[`setpoint[${a}]`]); spSource = "logged"; }
    else {
      const cfg = {
        rc_rates: arr("rc_rates") || (num("rcRate") ? [num("rcRate"), num("rcRate"), num("rcYawRate") || num("rcRate")] : [100, 100, 100]),
        rc_expo: arr("rc_expo") || (num("rcExpo") !== undefined ? [num("rcExpo"), num("rcExpo"), num("rcYawExpo") || 0] : [0, 0, 0]),
        rates: arr("rates") || [70, 70, 70], rates_type: num("rates_type") || 0,
      };
      setpoint = ax.map(a => { const rc = F[`rcCommand[${a}]`]; const out = new Float64Array(n); if (rc) for (let i = 0; i < n; i++) out[i] = rcToRate(rc[i], a, cfg) * (a === 2 ? -1 : 1); return out; });
      // BF yaw rcCommand sign is inverted relative to gyro; verify via correlation and flip if needed
      for (const a of ax) { let c = 0; for (let i = 0; i < n; i += 3) c += setpoint[a][i] * gyro[a][i]; if (c < 0) setpoint[a] = setpoint[a].map(v => -v); }
      spSource = "computed from rcCommand + rates";
    }

    // Throttle %
    let throttle = new Float64Array(n);
    if (F["setpoint[3]"]) for (let i = 0; i < n; i++) throttle[i] = clamp(F["setpoint[3]"][i] / 10, 0, 100);
    else if (F["rcCommand[3]"]) { const mn = h.motorOutput ? 1000 : 1000; for (let i = 0; i < n; i++) throttle[i] = clamp((F["rcCommand[3]"][i] - mn) / 10, 0, 100); }

    // Motors
    const motors = []; for (let m = 0; m < 8; m++) { const k = `motor[${m}]`; if (!F[k]) break; motors.push(F[k]); }
    const mo = h.motorOutput || [1000, 2000]; const mrange = Math.max(1, mo[1] - mo[0]);
    const motorPct = motors.map(mm => { const o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = clamp((mm[i] - mo[0]) / mrange * 100, -5, 105); return o; });
    // eRPM -> Hz
    const poles = num("motor_poles") || 14;
    const erpm = []; for (let m = 0; m < 8; m++) { const k = `eRPM[${m}]`; if (!F[k]) break; erpm.push(F[k]); }
    const motorHz = erpm.length ? erpm.map(e => { const o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = e[i] * 100 / (poles / 2) / 60; return o; }) : null;

    const pidP = ax.map(a => F[`axisP[${a}]`] || null), pidI = ax.map(a => F[`axisI[${a}]`] || null), pidD = ax.map(a => F[`axisD[${a}]`] || null), pidF = ax.map(a => F[`axisF[${a}]`] || null);
    let vbat = null; if (F.vbatLatest) { const sc = fwv >= 40000 || h.firmware.major > 2000 ? 0.01 : 0.01; vbat = F.vbatLatest.map(v => v * sc); }

    // Config summary
    const pidRows = ["rollPID", "pitchPID", "yawPID"].map(k => arr(k) || [0, 0, 0]);
    const ff = arr("ff_weight") || arr("feedforward_weight") || null;
    const dmin = arr("d_min"); const dmax = arr("d_max");
    const cfg = {
      pids: pidRows.map((r, i) => ({ P: r[0], I: r[1], D: r[2], F: ff ? ff[i] : null, Dmin: dmin ? dmin[i] : null, Dmax: dmax ? dmax[i] : null })),
      dScheme: dmax && !dmin ? "dmax" : (dmin ? "dmin" : "none"),
      simplified: num("simplified_pids_mode") || 0,
      sliders: {
        master: num("simplified_master_multiplier"), pi: num("simplified_pi_gain"), i: num("simplified_i_gain"), d: num("simplified_d_gain"),
        dmax: num("simplified_dmax_gain") ?? num("simplified_d_max_gain"), dmaxKey: raw["simplified_d_max_gain"] !== undefined ? "simplified_d_max_gain" : "simplified_dmax_gain", ff: num("simplified_feedforward_gain"), pitchD: num("simplified_pitch_d_gain"), pitchPI: num("simplified_pitch_pi_gain"),
        gyroFilter: num("simplified_gyro_filter"), gyroMult: num("simplified_gyro_filter_multiplier"), dtermFilter: num("simplified_dterm_filter"), dtermMult: num("simplified_dterm_filter_multiplier"),
      },
      dshotBidir: num("dshot_bidir"), rpmHarmonics: num("rpm_filter_harmonics") ?? num("gyro_rpm_notch_harmonics"),
      dynNotch: { min: num("dyn_notch_min_hz"), max: num("dyn_notch_max_hz"), count: num("dyn_notch_count"), q: num("dyn_notch_q") },
      dynIdle: num("dyn_idle_min_rpm"), tpaRate: num("tpa_rate"), tpaBreakpoint: num("tpa_breakpoint"),
      itermRelaxCutoff: num("iterm_relax_cutoff"), dmaxGain: num("d_max_gain"), antiGravity: num("anti_gravity_gain"), rpmWeights: arr("rpm_filter_weights"), debugMode: num("debug_mode"), thrustLinear: num("thrust_linear"),
      lpf: { g1: num("gyro_lpf1_static_hz"), g1dyn: arr("gyro_lpf1_dyn_hz"), g2: num("gyro_lpf2_static_hz"), d1: num("dterm_lpf1_static_hz"), d1dyn: arr("dterm_lpf1_dyn_hz"), d2: num("dterm_lpf2_static_hz") },
      gyroLpf: num("gyro_lpf1_static_hz") ?? num("gyro_lowpass_hz"), dtermLpf: num("dterm_lpf1_static_hz") ?? num("dterm_lowpass_hz"),
      looptime: num("looptime"), pidDenom: num("pid_process_denom") || 1, motorPoles: poles,
      ratesType: num("rates_type"), rates: arr("rates"), rcRates: arr("rc_rates"), rcExpo: arr("rc_expo"),
    };
    const pidHz = cfg.looptime ? 1e6 / cfg.looptime / cfg.pidDenom : null;

    // Flight segment (exclude ground time): motor avg above idle+4% or throttle > 5
    const active = new Uint8Array(n);
    const idleRef = motorPct.length ? pct(motorPct[0], 0.02) : 0;
    for (let i = 0; i < n; i++) {
      let ma = 0; for (const m of motorPct) ma += m[i]; ma /= Math.max(1, motorPct.length);
      active[i] = (motorPct.length ? ma > idleRef + 4 : throttle[i] > 5) ? 1 : 0;
    }
    let s = 0, e = n - 1; while (s < n && !active[s]) s++; while (e > s && !active[e]) e--;
    // trim 0.3s from each end to avoid takeoff/landing transients
    const pad = Math.round(0.3 * fs); s = Math.min(e, s + pad); e = Math.max(s, e - pad);

    return {
      header: h, fw: h.firmware, isBF, n, t, fs, dt, gyro, gyroUnfilt, unfiltSource, setpoint, spSource, throttle, motors, motorPct, motorHz, erpmAvailable: erpm.length > 0,
      pidP, pidI, pidD, pidF, vbat, cfg, pidHz, range: [s, e + 1], events: log.events, stats: log.stats,
      craft: raw["Craft name"] || "", board: raw["Board information"] || "", fwString: raw["Firmware revision"] || "", logStart: raw["Log start datetime"] || "",
    };
  }

  // ---------- Spectra ----------
  function fftSizeFor(fs) { return clamp(nextPow2(Math.round(fs / 4)), 256, 4096); }

  /** Welch PSD (amplitude spectrum in dB) over [s,e) */
  function welch(x, fs, s, e, N) {
    N = N || fftSizeFor(fs);
    const w = hann(N), hop = N >> 1, bins = N >> 1;
    const acc = new Float64Array(bins); let cnt = 0;
    const re = new Float64Array(N), im = new Float64Array(N);
    let wsum = 0; for (let i = 0; i < N; i++) wsum += w[i];
    for (let st = s; st + N <= e; st += hop) {
      const m = mean(x, st, st + N);
      for (let i = 0; i < N; i++) { re[i] = (x[st + i] - m) * w[i]; im[i] = 0; }
      fft(re, im);
      for (let k = 0; k < bins; k++) acc[k] += (re[k] * re[k] + im[k] * im[k]);
      cnt++;
    }
    const freq = new Float64Array(bins), amp = new Float64Array(bins);
    for (let k = 0; k < bins; k++) { freq[k] = k * fs / N; amp[k] = cnt ? Math.sqrt(acc[k] / cnt) * 2 / wsum : 0; }
    return { freq, amp, db: amp.map(a => 20 * Math.log10(a + 1e-6)), N, windows: cnt };
  }

  /** mean and peak PSD (dB) of a Welch spectrum between lo and hi Hz */
  function bandDb(sp, lo, hi) {
    if (!sp || sp.freq.length < 2) return null;
    const df = sp.freq[1]; let sum = 0, n = 0, mx = -Infinity, mf = 0;
    for (let k = 0; k < sp.freq.length; k++) { const f = sp.freq[k]; if (f < lo || f > hi) continue; const v = 10 * Math.log10(sp.amp[k] * sp.amp[k] / 2 / df + 1e-12); sum += v; n++; if (v > mx) { mx = v; mf = f; } }
    return n ? { mean: sum / n, max: mx, maxF: mf } : null;
  }

  /** Throttle (or time) vs frequency matrix */
  function heatmap(x, throttle, fs, s, e, opts = {}) {
    const N = opts.N || fftSizeFor(fs), w = hann(N), hop = N >> 2, bins = N >> 1, tb = opts.tbins || 50;
    const maxF = Math.min(fs / 2, opts.maxF || 1000); const fb = Math.min(bins, Math.ceil(maxF / (fs / N)));
    const acc = Array.from({ length: tb }, () => new Float64Array(fb)); const cnt = new Float64Array(tb);
    const re = new Float64Array(N), im = new Float64Array(N);
    let wsum = 0; for (let i = 0; i < N; i++) wsum += w[i];
    for (let st = s; st + N <= e; st += hop) {
      const th = mean(throttle, st, st + N); const b = clamp(Math.floor(th / 100 * tb), 0, tb - 1);
      const m = mean(x, st, st + N);
      for (let i = 0; i < N; i++) { re[i] = (x[st + i] - m) * w[i]; im[i] = 0; }
      fft(re, im);
      const row = acc[b]; for (let k = 0; k < fb; k++) row[k] += Math.sqrt(re[k] * re[k] + im[k] * im[k]) * 2 / wsum;
      cnt[b]++;
    }
    for (let b = 0; b < tb; b++) if (cnt[b]) for (let k = 0; k < fb; k++) acc[b][k] /= cnt[b];
    return { m: acc, cnt, fstep: fs / N, fbins: fb, tbins: tb, maxF: fb * fs / N };
  }

  // ---------- Step response (Wiener deconvolution) ----------
  function stepResponse(sp, gy, fs, s, e, opts = {}) {
    const winSec = opts.win || 1.0, respSec = opts.resp || 0.5, cut = opts.cutHz || 25;
    const L = Math.round(winSec * fs), R = Math.round(respSec * fs);
    if (e - s < L * 2) return null;
    const N = nextPow2(L * 2);
    // Tukey window
    const tw = new Float64Array(L), a = 0.5; for (let i = 0; i < L; i++) { const x = i / (L - 1); tw[i] = x < a / 2 ? 0.5 * (1 + Math.cos(2 * Math.PI / a * (x - a / 2))) : x > 1 - a / 2 ? 0.5 * (1 + Math.cos(2 * Math.PI / a * (x - 1 + a / 2))) : 1; }
    // SNR mask: high SNR under cut freq, rolling off above
    const sn = new Float64Array(N); for (let k = 0; k < N; k++) { const f = Math.min(k, N - k) * fs / N; const r = clamp((f - cut) / cut, 0, 1); sn[k] = 10 * (1 - r) + 1e-9; }
    const hop = Math.round(L / 4); const resps = [], weights = [], maxIn = [];
    const ir = new Float64Array(N), ii = new Float64Array(N), or = new Float64Array(N), oi = new Float64Array(N);
    for (let st = s; st + L <= e; st += hop) {
      let mx = 0; for (let i = st; i < st + L; i++) mx = Math.max(mx, Math.abs(sp[i]));
      if (mx < (opts.minInput || 20)) continue;
      ir.fill(0); ii.fill(0); or.fill(0); oi.fill(0);
      for (let i = 0; i < L; i++) { ir[i] = sp[st + i] * tw[i]; or[i] = gy[st + i] * tw[i]; }
      fft(ir, ii); fft(or, oi);
      // H = G * conj(I) / (|I|^2 + 1/sn)
      for (let k = 0; k < N; k++) {
        const den = ir[k] * ir[k] + ii[k] * ii[k] + 1 / sn[k];
        const rr = (or[k] * ir[k] + oi[k] * ii[k]) / den, ri = (oi[k] * ir[k] - or[k] * ii[k]) / den;
        or[k] = rr; oi[k] = ri;
      }
      ifft(or, oi);
      const step = new Float64Array(R); let c = 0; for (let i = 0; i < R; i++) { c += or[i]; step[i] = c; }
      resps.push(step); maxIn.push(mx);
    }
    if (resps.length < 3) return null;
    // Reject outliers: keep responses whose steady-state is plausible
    const good = []; for (let i = 0; i < resps.length; i++) { const ss = mean(resps[i], Math.round(R * 0.4), R); if (ss > 0.4 && ss < 1.6) good.push(i); }
    if (good.length < 3) return null;
    const lo = good.filter(i => maxIn[i] < 500), use = lo.length >= 3 ? lo : good;
    const avg = new Float64Array(R); for (const i of use) for (let k = 0; k < R; k++) avg[k] += resps[i][k] / use.length;
    // spread (std) for confidence band
    const sd = new Float64Array(R); for (const i of use) for (let k = 0; k < R; k++) sd[k] += (resps[i][k] - avg[k]) ** 2 / use.length; for (let k = 0; k < R; k++) sd[k] = Math.sqrt(sd[k]);
    const tms = Array.from({ length: R }, (_, i) => i / fs * 1000);
    // Split by move size (Volker): wiggles decide P/D balance, snaps decide D-max vs FF
    const group = idx => { if (idx.length < 5) return null; const a = new Float64Array(R); for (const i of idx) for (let k = 0; k < R; k++) a[k] += resps[i][k] / idx.length; return { t: tms, y: a, n: idx.length, metrics: stepMetrics(a, fs) }; };
    const byClass = { wiggle: group(good.filter(i => maxIn[i] < 200)), medium: group(good.filter(i => maxIn[i] >= 200 && maxIn[i] < 400)), snap: group(good.filter(i => maxIn[i] >= 400)) };
    return { t: tms, y: avg, sd, n: use.length, metrics: stepMetrics(avg, fs), byClass };
  }

  function stepMetrics(y, fs) {
    const R = y.length, at = ms => Math.min(R - 1, Math.round(ms / 1000 * fs));
    const ss = median(y.subarray(at(150), R));
    let peak = -Infinity, peakI = 0; for (let i = 0; i <= at(150); i++) if (y[i] > peak) { peak = y[i]; peakI = i; }
    let d50 = null; for (let i = 0; i < R; i++) if (y[i] >= 0.5 * ss) { d50 = i / fs * 1000; break; }
    let r90 = null; for (let i = 0; i < R; i++) if (y[i] >= 0.9 * ss) { r90 = i / fs * 1000; break; }
    const overshoot = ss > 0 ? (peak / ss - 1) * 100 : 0;
    let mn = Infinity; for (let i = peakI; i <= Math.min(R - 1, peakI + at(80)); i++) mn = Math.min(mn, y[i]);
    const bounce = ss > 0 ? Math.max(0, (1 - mn / ss) * 100) : 0;
    // tail wobble = std over 150-500ms (consistency/low-freq oscillation)
    const tail = y.subarray(at(150), R); const tm = mean(tail); let tv = 0; for (const v of tail) tv += (v - tm) ** 2; const wobble = Math.sqrt(tv / tail.length) * 100;
    let settle = null; for (let i = at(250); i >= 0; i--) if (Math.abs(y[i] - ss) > 0.1 * ss) { settle = (i + 1) / fs * 1000; break; }
    return { steady: ss, peak, peakMs: peakI / fs * 1000, overshoot, bounce, wobble, delay50: d50, rise90: r90, settleMs: settle };
  }

  // ---------- Cross-correlation lag (ms) ----------
  function lagMs(a0, b0, fs, s0, e0, maxLagMs = 40, hpHz = 0) {
    let a = a0, b = b0, s = s0, e = e0;
    if (hpHz) { a = highpass(a0, fs, hpHz, s0, e0); b = highpass(b0, fs, hpHz, s0, e0); s = 0; e = a.length; }
    const maxL = Math.round(maxLagMs / 1000 * fs); const step = Math.max(1, Math.floor((e - s) / 60000));
    let best = -Infinity, bestL = 0;
    const ma = mean(a, s, e), mb = mean(b, s, e);
    const cc = [];
    for (let L = 0; L <= maxL; L++) {
      let c = 0; for (let i = s; i + L < e; i += step) c += (a[i] - ma) * (b[i + L] - mb);
      cc.push(c); if (c > best) { best = c; bestL = L; }
    }
    // parabolic interpolation
    let frac = 0; if (bestL > 0 && bestL < maxL) { const y0 = cc[bestL - 1], y1 = cc[bestL], y2 = cc[bestL + 1]; const d = y0 - 2 * y1 + y2; if (d) frac = 0.5 * (y0 - y2) / d; }
    return (bestL + frac) / fs * 1000;
  }

  // ---------- simple one-pole highpass ----------
  function highpass(x, fs, fc, s, e) { const o = new Float64Array(e - s); const rc = 1 / (2 * Math.PI * fc), dt = 1 / fs, al = rc / (rc + dt); let py = 0, px = x[s]; for (let i = s; i < e; i++) { const y = al * (py + x[i] - px); o[i - s] = y; py = y; px = x[i]; } return o; }
  function lowpass(x, fs, fc) { const o = new Float64Array(x.length); const dt = 1 / fs, rc = 1 / (2 * Math.PI * fc), al = dt / (rc + dt); let y = x[0] || 0; for (let i = 0; i < x.length; i++) { y += al * (x[i] - y); o[i] = y; } return o; }

  function bandEnergy(spec, f0, f1) { let t = 0, c = 0; for (let k = 0; k < spec.freq.length; k++) if (spec.freq[k] >= f0 && spec.freq[k] < f1) { t += spec.amp[k] ** 2; c++; } return Math.sqrt(t); }

  // ---------- Peak finding in heatmap: classify motor vs fixed resonance ----------
  function noisePeaks(hm, minF = 60) {
    const k0 = Math.ceil(minF / hm.fstep);
    const rows = [];
    for (let b = 0; b < hm.tbins; b++) {
      if (hm.cnt[b] < 3) continue;
      const r = hm.m[b]; let best = 0, bi = -1;
      // median floor
      const fl = median(r.subarray(k0));
      for (let k = k0; k < hm.fbins; k++) if (r[k] > best) { best = r[k]; bi = k; }
      if (bi > 0) rows.push({ thr: (b + 0.5) / hm.tbins * 100, f: bi * hm.fstep, amp: best, snr: best / (fl + 1e-9), w: hm.cnt[b] });
    }
    if (rows.length < 3) return { rows, type: "unknown" };
    // weighted linear fit f = a + b*thr
    let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0; for (const r of rows) { sw += r.w; sx += r.w * r.thr; sy += r.w * r.f; sxx += r.w * r.thr * r.thr; sxy += r.w * r.thr * r.f; syy += r.w * r.f * r.f; }
    const mx = sx / sw, my = sy / sw, vx = sxx / sw - mx * mx, vy = syy / sw - my * my, cv = sxy / sw - mx * my;
    const corr = vx > 0 && vy > 0 ? cv / Math.sqrt(vx * vy) : 0; const slope = vx > 0 ? cv / vx : 0;
    const fSpread = Math.sqrt(Math.max(0, vy));
    const type = corr > 0.6 && slope > 1.5 ? "motor" : (fSpread < 0.12 * my ? "fixed" : "mixed");
    const strong = rows.filter(r => r.snr > 4);
    return { rows, corr, slope, meanF: my, fSpread, type, strongFrac: strong.length / rows.length, maxAmp: Math.max(...rows.map(r => r.amp)) };
  }

  // ---------- Propwash ----------
  function propwash(fl, s, e) {
    const { throttle, fs, gyro, setpoint } = fl; const out = { events: 0, score: null, perAxis: [0, 0, 0], list: [] };
    const win = Math.round(0.25 * fs); const look = Math.round(0.1 * fs);
    // error band-limited 20-90Hz-ish via highpass 15Hz on (gyro - setpoint)
    const errHP = [0, 1].map(a => { const err = new Float64Array(e - s); for (let i = s; i < e; i++) err[i - s] = gyro[a][i] - setpoint[a][i]; return highpass(err, fs, 15, 0, err.length); });
    const base = errHP.map(x => rms(x));
    const sc = [];
    for (let i = s + look; i < e - win; i++) {
      const dthr = throttle[i] - throttle[i - look];
      if (dthr < -15 && throttle[i - look] > 30) {
        // find when throttle bottoms out
        let j = i; while (j < e - win && throttle[j + 1] <= throttle[j]) j++;
        const vals = errHP.map(x => rms(x, j - s, j - s + win));
        sc.push((vals[0] / (base[0] + 1e-6) + vals[1] / (base[1] + 1e-6)) / 2);
        out.perAxis[0] += vals[0]; out.perAxis[1] += vals[1];
        out.list.push({ i: j, e: j + win, rms: (vals[0] + vals[1]) / 2, ratio: sc[sc.length - 1] });
        out.events++; i = j + win;
      }
    }
    if (out.events) { out.perAxis = out.perAxis.map(v => v / out.events); out.score = median(sc); out.rmsDps = (out.perAxis[0] + out.perAxis[1]) / 2; }
    return out;
  }

  // ---------- Build size from motor RPM (Volker) ----------
  function hoverMotorHz(fl, s, e, hoverThr, peaks) {
    if (fl.motorHz) {
      const v = []; const step = Math.max(1, Math.floor((e - s) / 20000));
      for (let i = s; i < e; i += step) if (Math.abs(fl.throttle[i] - hoverThr) < 6) { let m = 0; for (const h of fl.motorHz) m += h[i]; m /= fl.motorHz.length; if (m > 20) v.push(m); }
      if (v.length > 50) return { hz: median(v), source: "eRPM" };
    }
    // fall back to a throttle-tracking motor-noise peak near hover
    const p = peaks && peaks.find(x => x.type === "motor"); if (!p) return null;
    const near = p.rows.filter(r => Math.abs(r.thr - hoverThr) < 10); if (!near.length) return null;
    return { hz: median(near.map(r => r.f)), source: "gyro noise" };
  }
  function sizeClass(hz) {
    if (hz == null) return null;
    if (hz > 420) return { key: "tiny", label: "Whoop / 2–2.5\"" };
    if (hz > 290) return { key: "small", label: "3–3.5\"" };
    if (hz > 185) return { key: "five", label: "4–5\"" };
    if (hz > 125) return { key: "six", label: "6–7\"" };
    return { key: "big", label: "8\"+ / lifter" };
  }
  // ---------- Peak motor use in clean snap rolls/flips (Volker) ----------
  function snapMotorUse(fl, s, e) {
    const { fs, setpoint, motorPct, throttle } = fl; if (!motorPct.length) return null;
    const win = Math.round(0.15 * fs); const peaks = [];
    for (let i = s + win; i < e - win; i++) {
      if (Math.max(Math.abs(setpoint[0][i]), Math.abs(setpoint[1][i])) < 400) continue;
      let mx = 0, thr = 0; for (let k = i - win; k < i + win; k++) { thr = Math.max(thr, throttle[k]); for (const m of motorPct) if (m[k] > mx) mx = m[k]; }
      if (thr < 70) peaks.push(mx); // exclude punch-outs
      i += Math.round(0.5 * fs);
    }
    if (peaks.length < 4) return { events: peaks.length, median: null };
    return { events: peaks.length, median: median(peaks), p90: pct(peaks, 0.9) };
  }
  // ---------- Motor harmonics for RPM filter weights (Volker) ----------
  function rpmHarmonics(fl, hm, s, e) {
    if (!fl.motorHz || !fl.gyroUnfilt) return null;
    const tb = hm.tbins, out = []; const nyq = fl.fs / 2;
    for (let b = 0; b < tb; b++) {
      if (hm.cnt[b] < 6) continue; const lo = b / tb * 100, hi = (b + 1) / tb * 100;
      const v = []; for (let i = s; i < e; i += 7) if (fl.throttle[i] >= lo && fl.throttle[i] < hi) { let m = 0; for (const h of fl.motorHz) m += h[i]; v.push(m / fl.motorHz.length); }
      if (v.length < 20) continue; const F = median(v); if (F < 30 || 3 * F * 1.08 > nyq * 0.95) continue;
      const row = hm.m[b]; const floor = median(row.subarray(Math.ceil(40 / hm.fstep)));
      const amp = h => { let mx = 0; for (let k = Math.floor(h * F * 0.93 / hm.fstep); k <= Math.ceil(h * F * 1.07 / hm.fstep) && k < hm.fbins; k++) mx = Math.max(mx, row[k]); return mx / (floor + 1e-9); };
      out.push({ w: hm.cnt[b], h1: amp(1), h2: amp(2), h3: amp(3) });
    }
    if (out.length < 3) return null;
    const W = out.reduce((t, r) => t + r.w, 0), avg = k => out.reduce((t, r) => t + r[k] * r.w, 0) / W;
    const h1 = avg("h1"), h2 = avg("h2"), h3 = avg("h3");
    const blades = h3 > h2 * 1.25 ? 3 : h2 > h3 * 1.25 ? 2 : null;
    return { h1, h2, h3, blades, bins: out.length };
  }

  // ---------- Full analysis ----------
  function analyze(fl, range) {
    const [s, e] = range || fl.range; const fs = fl.fs; const res = { range: [s, e], fs, durationSec: (e - s) / fs };
    const ax = [0, 1, 2];
    res.spec = {
      gyro: ax.map(a => welch(fl.gyro[a], fs, s, e)),
      unfilt: fl.gyroUnfilt ? ax.map(a => welch(fl.gyroUnfilt[a], fs, s, e)) : null,
      dterm: ax.map(a => fl.pidD[a] ? welch(fl.pidD[a], fs, s, e) : null),
    };
    const src = fl.gyroUnfilt || fl.gyro;
    res.heat = {
      src: fl.gyroUnfilt ? "unfiltered" : "filtered",
      gyro: ax.map(a => heatmap(src[a], fl.throttle, fs, s, e)),
      gyroFilt: ax.map(a => heatmap(fl.gyro[a], fl.throttle, fs, s, e)),
      dterm: ax.map(a => fl.pidD[a] ? heatmap(fl.pidD[a], fl.throttle, fs, s, e) : null),
    };
    res.peaks = ax.map(a => noisePeaks(res.heat.gyro[a]));
    res.step = ax.map(a => stepResponse(fl.setpoint[a], fl.gyro[a], fs, s, e));
    res.lag = ax.map(a => res.step[a] ? res.step[a].metrics.delay50 : null);
    res.filterDelay = fl.gyroUnfilt && fs >= 900 ? ax.map(a => lagMs(fl.gyroUnfilt[a], fl.gyro[a], fs, s, e, 12, 20)) : null;
    // tracking error
    res.trackErr = ax.map(a => { const d = new Float64Array(e - s); for (let i = s; i < e; i++) d[i - s] = Math.abs(fl.gyro[a][i] - fl.setpoint[a][i]); return pct(d, 0.9); });
    // noise levels (deg/s RMS above 80 Hz)
    const hf = (x) => { const y = highpass(x, fs, 80, s, e); return rms(y); };
    res.noise = {
      gyroHF: ax.map(a => hf(fl.gyro[a])),
      unfiltHF: fl.gyroUnfilt ? ax.map(a => hf(fl.gyroUnfilt[a])) : null,
      dtermHF: ax.map(a => fl.pidD[a] ? hf(fl.pidD[a]) : null),
      unfiltLow: fl.gyroUnfilt ? ax.map(a => bandEnergy(res.spec.unfilt[a], 20, 80)) : null,
      // power spectral density in dB ((deg/s)^2/Hz) over 100-500 Hz, the way PIDtoolbox / Blackbox Explorer read noise
      gyroDb: ax.map(a => bandDb(res.spec.gyro[a], 100, 500)),
      dtermDb: ax.map(a => res.spec.dterm[a] ? bandDb(res.spec.dterm[a], 100, 500) : null),
      unfiltDb: fl.gyroUnfilt ? ax.map(a => bandDb(res.spec.unfilt[a], 100, 500)) : null,
    };
    res.filterAttenuation = fl.gyroUnfilt ? ax.map(a => res.noise.gyroHF[a] / (res.noise.unfiltHF[a] + 1e-9)) : null;
    // motors
    const M = fl.motorPct; const nm = M.length;
    let sat = 0, anySat = 0, total = e - s; const avg = new Float64Array(nm);
    for (let i = s; i < e; i++) { let st = 0; for (let m = 0; m < nm; m++) { avg[m] += M[m][i]; if (M[m][i] >= 99) st = 1; } anySat += st; }
    for (let m = 0; m < nm; m++) avg[m] /= total;
    const mAvg = nm ? avg.reduce((x, y) => x + y, 0) / nm : 0;
    res.motors = { count: nm, avg: Array.from(avg), mean: mAvg, satPct: anySat / total * 100, imbalance: nm ? Math.max(...avg) - Math.min(...avg) : 0, noise: M.map(m => hfMotor(m)) };
    function hfMotor(m) { const y = highpass(m, fs, 100, s, e); return rms(y); }
    // I-term offset in steady flight (roll/pitch)
    res.iterm = ax.map(a => fl.pidI[a] ? mean(fl.pidI[a], s, e) : null);
    res.throttle = { mean: mean(fl.throttle, s, e), p95: pct(fl.throttle.subarray(s, e), 0.95), hoverEst: pct(fl.throttle.subarray(s, e), 0.35) };
    res.prop = propwash(fl, s, e);
    const hov = hoverMotorHz(fl, s, e, res.throttle.hoverEst, res.peaks);
    res.build = { hoverHz: hov ? hov.hz : null, hzSource: hov ? hov.source : null, size: sizeClass(hov && hov.hz) };
    res.snapMotor = snapMotorUse(fl, s, e);
    res.harmonics = rpmHarmonics(fl, res.heat.gyro[0], s, e);
    // high-throttle oscillation (TPA): low-mid band error at >70% vs <50%
    res.tpa = tpaCheck(fl, s, e);
    // stick activity
    res.stickActivity = ax.map(a => pct(Float64Array.from(fl.setpoint[a].subarray(s, e), Math.abs), 0.98));
    if (fl.vbat) { const v = fl.vbat.subarray(s, e); res.vbat = { start: pct(v, 0.9), min: pct(v, 0.01), sagPct: 0 }; }
    return res;
  }

  function tpaCheck(fl, s, e) {
    const { fs, throttle, gyro, setpoint } = fl;
    const errs = [0, 1].map(a => { const err = new Float64Array(e - s); for (let i = s; i < e; i++) err[i - s] = gyro[a][i] - setpoint[a][i]; return highpass(err, fs, 20, 0, err.length); });
    let hi = 0, hc = 0, mid = 0, mc = 0;
    for (let i = 0; i < e - s; i++) { const th = throttle[i + s]; const v = (errs[0][i] ** 2 + errs[1][i] ** 2) / 2; if (th > 70) { hi += v; hc++; } else if (th > 25 && th < 55) { mid += v; mc++; } }
    return { hiRms: hc > fs * 0.3 ? Math.sqrt(hi / hc) : null, midRms: mc ? Math.sqrt(mid / mc) : null, hiSec: hc / fs };
  }

  return { fft, welch, heatmap, stepResponse, buildFlight, analyze, lagMs, lowpass, mean, rms, pct, median, clamp };
})();
if (typeof module !== "undefined") module.exports = AN;
