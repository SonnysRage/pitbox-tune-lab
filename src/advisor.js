/* ============================================================
 * Tuning advisor: turns analysis into ranked, actionable advice
 * and a ready-to-paste Betaflight CLI block.
 * ============================================================ */
const ADV = (() => {
  const AX = ["roll", "pitch", "yaw"];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const r5 = v => Math.round(v / 5) * 5;
  const f1 = v => (v == null || !isFinite(v)) ? "–" : (+v).toFixed(1);
  const f0 = v => (v == null || !isFinite(v)) ? "–" : Math.round(v).toString();

  // score helpers: 100 at good, 0 at bad (linear)
  const sc = (v, good, bad) => v == null ? null : clamp(100 * (bad - v) / (bad - good), 0, 100);

  function fwInfo(fl) {
    const f = fl.fw; const v = f.major >= 2000 ? f.major * 100 + f.minor : f.major * 10000 + f.minor * 100 + f.patch; // 2025.12 -> 202512; 4.5.1 -> 40501
    const modern2025 = f.major >= 2025;
    const ge43 = modern2025 || f.major > 4 || (f.major === 4 && f.minor >= 3);
    return { v, modern2025, ge43, ge42: modern2025 || f.major > 4 || (f.major === 4 && f.minor >= 2), label: `${f.name} ${f.str}` };
  }

  function advise(fl, an, opts = {}) {
    const fw = fwInfo(fl), cfg = fl.cfg;
    const findings = [];
    const add = (o) => findings.push(Object.assign({ severity: "info", area: "General", cli: [], actions: [] }, o));
    // feedforward is on if the config says so, or (no config F values) if the logged FF term ever moves
    const ffLogged = fl.pidF.some(arr => { if (!arr) return false; for (let i = 0; i < arr.length; i += 50) if (Math.abs(arr[i]) > 0.5) return true; return false; });
    const ffOn = cfg.pids.some(p => p.F > 0) || (!cfg.pids.some(p => p.F != null && p.F >= 0) && ffLogged);

    // ---------- Data quality ----------
    const dq = [];
    if (an.durationSec < 20) dq.push({ level: "warn", text: `Only ${f0(an.durationSec)} s of flight found — fly at least 60–90 s for reliable results.` });
    if (fl.fs < 900) dq.push({ level: "warn", text: `Log rate is ${f0(fl.fs)} Hz, so frequencies above ${f0(fl.fs / 2)} Hz are invisible. Log at 2 kHz for full noise analysis.`, cli: fw.ge43 ? ["set blackbox_sample_rate = 1/2"] : [] });
    const hasUnfiltField = fw.modern2025 || (fl.fw.major === 4 && fl.fw.minor >= 5); // 4.5 added the gyroUnfilt field; GYRO_SCALED is gone from 2025.12 on
    if (!fl.gyroUnfilt) dq.push({ level: "warn", text: hasUnfiltField ? "No unfiltered gyro in this log. Turn on the 'Gyro (unfiltered)' field for Blackbox (the line is in the CLI box) so noise sources and filter delay can be measured." : "No unfiltered gyro in this log. Set debug mode to GYRO_SCALED so noise sources and filter delay can be measured.", cli: hasUnfiltField ? ["set blackbox_disable_gyrounfilt = OFF"] : ["set debug_mode = GYRO_SCALED"] });
    const stickMax = Math.max(an.stickActivity[0], an.stickActivity[1]);
    if (stickMax < 80) dq.push({ level: "warn", text: `Very little stick input (peak ~${f0(stickMax)}°/s). Step-response results need snap rolls, flips and sharp stick moves.` });
    if (fl.spSource !== "logged") dq.push({ level: "info", text: "Setpoint was reconstructed from rcCommand and rates (older firmware). Step response is still valid but slightly less precise." });
    if (fl.stats && fl.stats.corrupt > 50) dq.push({ level: "warn", text: `${fl.stats.corrupt} corrupt frames were skipped. The log may have dropouts — try a lower logging rate or check the flash/SD.` });

    // ---------- Per-axis PID analysis ----------
    const mult = AX.map(() => ({ P: 1, I: 1, D: 1, F: 1, why: { P: [], I: [], D: [], F: [] } }));
    const noiseD = an.noise.dtermHF; // D-term HF RMS
    const gyroHFearly = Math.max(an.noise.gyroHF[0], an.noise.gyroHF[1]);
    const noiseKnown = fl.fs >= 900 && !!fl.gyroUnfilt; // low-rate logs hide motor noise, so never add D or remove filtering on them
    // filtered gyro noise as PSD in dB over 100-500 Hz (roll/pitch worst). Clean tunes sit around -30 dB or below.
    const gDbs = (an.noise.gyroDb || []).slice(0, 2).filter(Boolean);
    const gDb = gDbs.length ? Math.max(...gDbs.map(d => d.mean)) : null, gPk = gDbs.length ? Math.max(...gDbs.map(d => d.max)) : null;
    const gyroLoud = gDb != null ? (gDb > -27 || gPk > -12) : gyroHFearly > 2.2;
    const dNoisy = a => !noiseKnown || gyroLoud || (noiseD[a] != null && noiseD[a] > 9);
    const dVeryNoisy = a => noiseD[a] != null && noiseD[a] > 11;
    const noD = a => !noiseKnown ? ` This log can't show high-frequency noise (${Math.round(fl.fs)} Hz${fl.gyroUnfilt ? "" : ", no unfiltered gyro"}), so adding D isn't safe to suggest. Re-log at 2 kHz with unfiltered gyro to unlock it.` : (gyroLoud ? ` The gyro is already noisy (${gDb != null ? f0(gDb) + " dB above 100 Hz after filtering" : f1(gyroHFearly) + "°/s after filtering"}), so adding D would heat the motors.` : ` D-term noise ${f1(noiseD[a])} is high, so adding D would heat the motors.`);
    const stepScores = [];

    const conf = AX.map((_, a) => { const st = an.step[a]; if (!st) return "none"; const act = an.stickActivity[a]; return st.n >= 40 && act >= 150 ? "high" : st.n >= 20 && act >= 60 ? "medium" : "low"; });
    const multSnapshot = () => mult.map(m => ({ P: m.P, I: m.I, D: m.D, F: m.F }));
    // step data split by move type: wiggles (<200°/s) for P/D balance, snaps (>400°/s) for D-max vs feedforward
    const wig = a => { const b = an.step[a] && an.step[a].byClass && an.step[a].byClass.wiggle; return b && b.n >= 20 ? b : null; };
    const snp = a => { const b = an.step[a] && an.step[a].byClass && an.step[a].byClass.snap; return b && b.n >= 10 ? b : null; };
    // power class from 50% rise time on small moves (approximate)
    const d50s = [0, 1].map(a => { const src = wig(a) || an.step[a]; return src && conf[a] !== "low" ? src.metrics.delay50 : null; }).filter(v => v != null);
    const d50 = d50s.length && fl.fs >= 400 ? d50s.reduce((x, y) => x + y, 0) / d50s.length : null;
    const power = d50 == null ? null : d50 <= 10 ? "punchy" : d50 >= 16 ? "lifter" : "normal";
    // motor speed at hover from eRPM (only trusted source for filter targets)
    const hoverHz = an.build && an.build.hzSource === "eRPM" ? an.build.hoverHz : null;
    // the pilot's own prop size beats the RPM estimate
    const ub = opts.build || {}; const uProp = +ub.prop || null, uBlades = +ub.blades || null;
    const fastProps = uProp ? uProp <= 3.5 : hoverHz != null && hoverHz > 290, slowProps = uProp ? uProp >= 6 : hoverHz != null && hoverHz < 150;
    const ffCut = [false, false, false];
    for (const a of [0, 1, 2]) {
      const st = an.step[a]; if (!st) continue;
      const m = st.metrics, name = AX[a], yaw = a === 2;
      const nFind = findings.length, before = multSnapshot()[a];
      const osLimit = yaw ? 30 : (ffOn ? 18 : 12);
      const sc1 = sc(m.overshoot, osLimit * 0.6, osLimit * 3), sc2 = sc(m.bounce, 3, 25), sc3 = sc(m.wobble, 3, 12), sc4 = sc(Math.abs(1 - m.steady) * 100, 3, 20);
      if (!yaw) stepScores.push(0.4 * sc1 + 0.3 * sc2 + 0.15 * sc3 + 0.15 * sc4);
      const ev = `Peak ${f0(m.overshoot)}% over target at ${f0(m.peakMs)} ms, bounce-back ${f0(m.bounce)}%, settles at ${m.steady.toFixed(2)}, ${st.n} stick moves averaged.`;

      if (yaw) {
        if (m.overshoot > 45 && m.bounce > 12) { mult[a].P *= 0.9; mult[a].why.P.push("yaw overshoot"); add({ severity: "medium", area: "Yaw", axis: a, title: "Yaw overshoots and snaps back", detail: ev, actions: ["Lower yaw P by about 10%."] }); }
        if (m.steady < 0.78) { mult[a].I *= 1.1; mult[a].why.I.push("yaw undershoot"); add({ severity: "low", area: "Yaw", axis: a, title: "Yaw settles short of target", detail: ev, actions: ["Raise yaw I by about 10% so yaw holds heading through throttle changes."] }); }
        if (conf[a] === "low") { Object.assign(mult[a], before); for (let k = nFind; k < findings.length; k++) { findings[k].lowConfidence = true; findings[k].severity = "low"; } }
        continue;
      }

      const bW = wig(a) ? wig(a).metrics.bounce : m.bounce;
      if (bW > 8 || (m.overshoot > osLimit * 1.6 && bW > 4)) {
        // under-damped
        const sev = m.bounce > 18 || m.overshoot > osLimit * 3 ? "high" : "medium";
        if (!dNoisy(a)) {
          const k = 1.1; mult[a].D *= k; mult[a].why.D.push("damp bounce-back");
          add({ severity: sev, area: "PID", axis: a, title: `${cap(name)} is under-damped — it overshoots then bounces back`, detail: ev, actions: [`Raise ${name} D by about ${Math.round((k - 1) * 100)}% to damp the bounce.`, `D-term noise is OK (${f1(noiseD[a])}), so there's room for more D.`] });
        } else {
          mult[a].P *= 0.9; mult[a].why.P.push("bounce with noisy D");
          add({ severity: sev, area: "PID", axis: a, title: noiseKnown ? `${cap(name)} bounces, but D-term is already noisy` : `${cap(name)} bounces — lowering P (safest with this log)`, detail: ev + noD(a), actions: [`Lower ${name} P by about 10% instead of raising D.`, "Recheck after fixing the noise issues below — you may get room for more D."] });
        }
      } else if (m.overshoot > osLimit && ffOn) {
        const strongFF = m.overshoot > osLimit * 2, punchyCut = !strongFF && power === "punchy";
        if (strongFF) { mult[a].F *= 0.85; mult[a].why.F.push("smooth overshoot"); ffCut[a] = true; }
        else if (punchyCut) { mult[a].F *= 0.9; mult[a].why.F.push("punchy build overshoot"); ffCut[a] = true; }
        add({ severity: strongFF ? "medium" : "low", area: "PID", axis: a, ffFinding: true, title: `${cap(name)} overshoots cleanly (feedforward-driven)`, detail: ev + " The overshoot decays smoothly with little bounce, which points at feedforward rather than a P/D imbalance." + (punchyCut ? ` This quad responds fast (about ${f0(d50)} ms to 50%), and on punchy builds overshoot is best handled with less feedforward rather than less P.` : ""), actions: [strongFF ? `Lower ${name} feedforward by about 15% for a crisper stop.` : punchyCut ? `Lower ${name} feedforward by about 10%.` : `Optional: lower ${name} feedforward ~10% if you want a crisper stop. Many pilots like a little overshoot for a snappy feel, so this isn't in the patch.`] });
      } else if (m.overshoot > osLimit) {
        if (!dNoisy(a)) { mult[a].D *= 1.1; mult[a].why.D.push("overshoot"); }
        else { mult[a].P *= 0.92; mult[a].why.P.push("overshoot with noisy D"); }
        add({ severity: "medium", area: "PID", axis: a, title: `${cap(name)} overshoots`, detail: ev, actions: [dNoisy(a) ? `Lower ${name} P by about 8% instead of adding D.${noD(a)}` : `Raise ${name} D by about 10%.`] });
      } else if (m.overshoot < 3 && m.delay50 != null && m.delay50 > 14) {
        mult[a].P *= 1.1; mult[a].why.P.push("sluggish");
        if (ffOn) { mult[a].F *= 1.1; mult[a].why.F.push("sluggish"); }
        add({ severity: "medium", area: "PID", axis: a, title: `${cap(name)} feels soft / slow to respond`, detail: ev + ` It takes ${f0(m.delay50)} ms to reach 50%.`, actions: [`Raise ${name} P by about 10%${ffOn ? " and feedforward by 10%" : ""} for a sharper response.`] });
      }
      if (m.steady < 0.9) {
        mult[a].I *= 1.1; mult[a].why.I.push("undershoot");
        add({ severity: "low", area: "PID", axis: a, title: `${cap(name)} doesn't fully reach the target rate`, detail: ev, actions: [`Raise ${name} I by about 10%.`] });
      } else if (m.steady > 1.1 && m.wobble > 6) {
        mult[a].I *= 0.9; mult[a].why.I.push("I overshoot");
        add({ severity: "low", area: "PID", axis: a, title: `${cap(name)} I-term overshoots / slow wobble`, detail: ev, actions: [`Lower ${name} I by about 10%, or raise iterm_relax_cutoff slightly.`] });
      }
      if (dVeryNoisy(a) && !(mult[a].D > 1)) {
        mult[a].D *= 0.9; mult[a].why.D.push("D-term noise");
      }
      if (conf[a] === "low") {
        Object.assign(mult[a], before);
        for (let k = nFind; k < findings.length; k++) { findings[k].lowConfidence = true; findings[k].severity = "low"; findings[k].actions.push("Low confidence: not enough stick input on this axis. Fly a pack with sharp flips and rolls before changing anything."); }
      }
    }

    // ---------- Snap moves (>400°/s): D-max vs feedforward ----------
    const dmaxWant = [];
    for (const a of [0, 1]) {
      const sn = snp(a), st = an.step[a]; if (!sn || !st || conf[a] === "low") continue;
      const s2 = sn.metrics, name = AX[a], osLimit = ffOn ? 18 : 12;
      const settlesFast = s2.settleMs != null && s2.settleMs < 80 && s2.bounce < 8;
      const ffF = findings.find(f => f.ffFinding && f.axis === a);
      if (ffF && ffCut[a] && settlesFast && s2.overshoot <= osLimit * 1.5) {
        mult[a].F = 1; mult[a].why.F = []; ffCut[a] = false; ffF.severity = "low";
        ffF.detail += ` In the ${sn.n} snap moves it peaks ${f0(s2.overshoot)}% over and settles in ${f0(s2.settleMs)} ms with no real bounce, so that overshoot is harmless.`;
        ffF.actions = [`Optional: lower ${name} feedforward ~10% for a crisper stop on small moves. Left out of the patch because snaps settle cleanly.`];
      }
      const wB = wig(a) ? wig(a).metrics.bounce : st.metrics.bounce;
      if (s2.bounce > 12 && wB <= 8) {
        const ok = !dNoisy(a); if (ok) dmaxWant.push(a);
        add({ severity: "low", area: "PID", axis: a, title: `${cap(name)} bounces after snaps, but small moves are fine`, detail: `Small stick moves settle cleanly (bounce-back ${f0(wB)}%), but the ${sn.n} snap moves above 400°/s bounce back ${f0(s2.bounce)}%. That points at D-max (dynamic damping) running out on big moves, not base D.`, actions: [ok ? "Raise D-max / the dynamic damping slider by about 10%." : "More D-max would help, but this log doesn't show enough noise headroom to add D safely. Sort the noise (or log at 2 kHz with unfiltered gyro) first."] });
      }
      if (s2.steady > 1.12 && s2.wobble > 6) add({ severity: "low", area: "PID", axis: a, title: `${cap(name)} I-term winds up in snaps`, detail: `After snap moves the rate keeps going past target (settles at ${s2.steady.toFixed(2)}, slow wobble ${f1(s2.wobble)}). That's I-term windup.`, actions: [cfg.itermRelaxCutoff != null ? `Lower iterm_relax_cutoff a little (now ${cfg.itermRelaxCutoff}), e.g. to ${Math.max(5, cfg.itermRelaxCutoff - 5)}.` : "Make sure iterm_relax is on (RP) with a cutoff around 10–15."] });
    }

    // roll vs pitch balance
    if (an.step[0] && an.step[1]) {
      const r = an.step[0].metrics, p = an.step[1].metrics;
      if (p.bounce - r.bounce > 8 && !dNoisy(1)) add({ severity: "low", area: "PID", title: "Pitch is less damped than roll", detail: `Pitch bounce-back ${f0(p.bounce)}% vs roll ${f0(r.bounce)}%. Pitch has more inertia on most frames and usually needs more D than roll.`, actions: ["Raise the Pitch:Roll D ratio (pitch D slider) by ~10%."] });
    }

    // ---------- Noise & filtering ----------
    const gHF = an.noise.gyroHF, uHF = an.noise.unfiltHF;
    const worstG = Math.max(gHF[0], gHF[1]), worstU = uHF ? Math.max(uHF[0], uHF[1]) : null;
    const worstD = Math.max(noiseD[0] || 0, noiseD[1] || 0);
    const filterCli = [];
    const sl = cfg.sliders;
    // Are the sliders actually applied? If not, "simplified_tuning apply" would also move everything else to what the sliders say.
    const drift = sliderDrift(cfg, fw), slidersSync = !drift.length;
    const simpFilters = sl.gyroFilter === 1 && sl.gyroMult != null && slidersSync;
    const pk = an.peaks;
    const motorPeak = pk.slice(0, 2).some(p => p.type === "motor" && p.strongFrac > 0.4);
    const fixedPk = pk.slice(0, 2).find(p => p.type === "fixed" && p.strongFrac > 0.5 && p.meanF > 70);
    const rpmOn = cfg.dshotBidir === 1 && (cfg.rpmHarmonics == null || cfg.rpmHarmonics > 0);

    if (worstG > 4 || worstD > 11) {
      add({ severity: "high", area: "Noise", title: "Filtered gyro / D-term is noisy — motors will run hot", detail: `Filtered gyro noise ${f1(worstG)}°/s RMS above 80 Hz, D-term noise ${f1(worstD)}. Healthy is under ~2°/s and ~6.`, actions: ["Check for bent props, loose motor screws, a loose stack or a flapping antenna/strap first. Filters can't fix mechanical problems.", simpFilters ? "Then lower the gyro and D-term filter sliders by ~20% (more filtering)." : "Then lower gyro_lpf1 / dterm_lpf1 cutoffs by ~20%.", "Feel the motors after a 30 s hover. If they're hot, land and fix noise before flying hard."] });
      // fast-spinning small props put noise higher up, so they need less extra filtering than big slow props
      const k = fastProps ? 0.9 : 0.8;
      if (simpFilters) { filterCli.push(`set simplified_gyro_filter_multiplier = ${clamp(r5((sl.gyroMult || 100) * k), 10, 200)}`); if (sl.dtermMult != null) filterCli.push(`set simplified_dterm_filter_multiplier = ${clamp(r5((sl.dtermMult || 100) * k), 10, 200)}`); }
    } else if ((gDb != null ? gDb > -28 || gPk > -12 : worstG > 2.2) || worstD > 9) {
      const trim = slowProps && simpFilters && (sl.gyroMult || 100) > 100;
      add({ severity: "medium", area: "Noise", title: "Noise is a bit elevated", detail: `Filtered gyro noise ${gDb != null ? f0(gDb) + " dB above 100 Hz (clean is about -30 dB or lower), " : ""}${f1(worstG)}°/s RMS, D-term ${f1(worstD)}.` + (trim ? ` The props spin slowly (about ${f0(hoverHz)} Hz at hover), so their noise sits low in the spectrum where a filter slider above 100 lets it through.` : ""), actions: [trim ? "Bring the filter sliders back toward 100 (included below), and inspect props and motor bells." : "Inspect props and motor bells. A small filter increase (slider -10%) will cool things down if the hardware is fine."] });
      if (trim) { filterCli.push(`set simplified_gyro_filter_multiplier = ${Math.max(100, r5(sl.gyroMult * 0.9))}`); if (sl.dtermMult != null && sl.dtermMult > 100) filterCli.push(`set simplified_dterm_filter_multiplier = ${Math.max(100, r5(sl.dtermMult * 0.9))}`); }
    }

    if (motorPeak && !rpmOn && fl.isBF) {
      const p = pk.find(x => x.type === "motor");
      add({ severity: "high", area: "Filters", title: "Motor noise tracks throttle, but the RPM filter is off", detail: `The main noise peak moves with throttle (correlation ${f1(p.corr)}, ~${f0(p.meanF)} Hz average). That's motor noise, and the RPM filter removes it with almost no delay.`, actions: ["Enable bidirectional DShot and the RPM filter (needs BLHeli_32, Bluejay or AM32 ESCs).", "Check motor_poles matches your motors (usually 14 for 22xx–28xx)."], cli: fw.ge43 ? ["# WARNING: only if your ESCs support bidirectional DShot", "# WARNING: (BLHeli_32, Bluejay or AM32). If not, the quad", "# WARNING: won't arm - undo with: set dshot_bidir = OFF", "set dshot_bidir = ON", "set rpm_filter_harmonics = 3", `set motor_poles = ${cfg.motorPoles || 14}`] : ["# WARNING: only if your ESCs support bidirectional DShot", "# WARNING: (BLHeli_32, Bluejay or AM32). If not, the quad", "# WARNING: won't arm - undo with: set dshot_bidir = OFF", "set dshot_bidir = ON", "set gyro_rpm_notch_harmonics = 3", `set motor_poles = ${cfg.motorPoles || 14}`] });
    } else if (motorPeak && rpmOn && worstU != null && worstU > 15) {
      add({ severity: "medium", area: "Filters", title: "Strong motor noise despite the RPM filter", detail: `Unfiltered gyro noise ${f1(worstU)}°/s RMS, peak tracking throttle at ~${f0(pk[0].meanF)} Hz.`, actions: ["Likely a damaged prop, bent motor shaft or worn bearing. Spin each motor by hand and swap props.", "Confirm motor_poles is correct — a wrong value makes the RPM filter miss its target."] });
    }

    // RPM filter harmonic weights (advice only: blade count can't be read reliably from a log)
    const wts = cfg.rpmWeights;
    if (rpmOn && uBlades !== 4 && wts && wts.length === 3 && wts.every(w => w === 100) && noiseKnown && (gDb != null ? gDb < -30 && gPk < -15 : worstG <= 2) && (worstU == null || worstU < 15) && !(motorPeak && worstU != null && worstU > 10)) {
      const h = an.harmonics; const hint = uBlades ? "" : h && h.blades ? ` The log hints at ${h.blades}-blade props (strongest motor harmonic is the ${h.blades === 3 ? "3rd" : "2nd"}), but that guess is unreliable, so go by what's actually on the quad.` : "";
      add({ severity: "low", area: "Filters", title: "Free latency: weight the RPM filter harmonics", detail: `The RPM filter is running all three harmonics at full strength (rpm_filter_weights = 100,100,100). On a clean quad you can relax the harmonics your props don't excite and win back a little filter delay.` + hint, actions: uBlades === 3 ? ["Your tri-blade props, clean motors: set rpm_filter_weights = 100,0,50", "Slightly bent bells or props: use 100,30,80 instead.", "Not in the patch: paste it yourself, then check motor temps after a hover."] : uBlades === 2 ? ["Your two-blade props, clean motors: set rpm_filter_weights = 100,60,0", "Slightly bent bells or props: use 100,80,0 instead.", "Not in the patch: paste it yourself, then check motor temps after a hover."] : ["Tri-blade props, clean motors: set rpm_filter_weights = 100,0,50", "Two-blade props, clean motors: set rpm_filter_weights = 100,60,0", "Slightly bent bells or props: use 100,30,80 (tri) or 100,80,0 (two-blade) instead.", "Not in the patch: pick the line that matches your props, paste it, then check motor temps after a hover."] });
    }

    if (fixedPk) {
      const f = fixedPk.meanF, dn = cfg.dynNotch;
      const covered = dn.min != null && dn.max != null && dn.min <= f * 0.85 && dn.max >= f * 1.15;
      add({ severity: covered ? "low" : "medium", area: "Filters", title: `Frame resonance at ~${f0(f)} Hz`, detail: `A noise peak stays near ${f0(f)} Hz whatever the throttle, so it's mechanical (frame arm, stack or camera) rather than motor RPM. Dynamic notch range is ${dn.min ?? "?"}–${dn.max ?? "?"} Hz${covered ? " and covers it" : " and does NOT cover it"}.`, actions: covered ? ["The dynamic notch should catch this. Soft-mounting the stack or tightening arm screws will reduce it further."] : ["Widen the dynamic notch range to cover this peak."], cli: covered ? [] : [`set dyn_notch_min_hz = ${clamp(Math.min(dn.min || 9999, Math.round(f * 0.8 / 5) * 5), 60, 250)}`, `set dyn_notch_max_hz = ${Math.max(dn.max || 0, Math.round(f * 1.25 / 10) * 10)}`] });
    }

    // filter latency opportunity
    if (an.filterDelay && worstG < 1.2 && worstD < 5 && (worstU == null || worstU < 10)) {
      const fd = Math.max(an.filterDelay[0], an.filterDelay[1]);
      const room = !slowProps || (sl.gyroMult || 100) < 100; // big slow props: don't push filtering below default
      if (fd > (fastProps ? 1.3 : 1.8) && room) {
        add({ severity: "low", area: "Filters", title: "Clean quad — you can filter less for a sharper feel", detail: `Gyro filtering adds ~${fd.toFixed(1)} ms of delay, but the filtered signal is very clean (${f1(worstG)}°/s). There's headroom to cut filtering.`, actions: [simpFilters ? "Raise the gyro filter slider ~10% and the D-term slider ~5%, then check motor temps." : "Raise gyro_lpf1_static_hz ~10%, then check motor temps.", "Raise in small steps. Stop if motors come down warm or you hear a high-pitched whine."] });
        const capHi = v => slowProps ? Math.min(v, 100) : v;
        if (simpFilters) { filterCli.push(`set simplified_gyro_filter_multiplier = ${capHi(clamp(r5((sl.gyroMult || 100) * 1.1), 10, 200))}`); if (sl.dtermMult != null) filterCli.push(`set simplified_dterm_filter_multiplier = ${capHi(clamp(r5((sl.dtermMult || 100) * 1.05), 10, 200))}`); }
      }
    }

    // ---------- Propwash ----------
    const pw = an.prop;
    if (pw.events >= 3 && pw.rmsDps != null) {
      if (pw.rmsDps > 6) {
        const cli = [];
        if (rpmOn && (cfg.dynIdle == null || cfg.dynIdle === 0) && fw.ge42) cli.push("set dyn_idle_min_rpm = 35");
        add({ severity: pw.rmsDps > 10 ? "high" : "medium", area: "Propwash", title: "Propwash oscillation after throttle chops", detail: `Across ${pw.events} throttle chops, the wobble afterwards averaged ${f1(pw.rmsDps)}°/s RMS. Under 4 is good.`, actions: ["Raise D (and D-max / dynamic D) on roll and pitch — D is what fights propwash.", rpmOn && !cfg.dynIdle ? "Turn on dynamic idle (dyn_idle_min_rpm ≈ 30–40) to keep props loaded on low throttle." : "Make sure dynamic idle is on (with RPM filtering).", fw.ge43 ? "Try thrust_linear 20–30 for better low-throttle authority." : "Try a slightly higher idle."], cli });
        for (const a of [0, 1]) if (!dNoisy(a) && mult[a].D < 1.1) { mult[a].D = Math.max(mult[a].D, 1.08); mult[a].why.D.push("propwash"); }
      }
    }

    // ---------- Motors ----------
    const mo = an.motors;
    if (mo.satPct > 3) add({ severity: mo.satPct > 8 ? "high" : "medium", area: "Motors", title: "Motors are saturating", detail: `At least one motor was pinned at 100% for ${f1(mo.satPct)}% of the flight. When motors saturate, the PID loop loses authority and the quad can wobble or drift.`, actions: ["Usually down to very aggressive throws, a heavy build or tired batteries. Lower the master multiplier ~10%, or check the battery and motors.", "If it happens during punch-outs only, it's expected."] });
    if (mo.count >= 4 && mo.imbalance > 7) {
      const hi = mo.avg.indexOf(Math.max(...mo.avg)), lo = mo.avg.indexOf(Math.min(...mo.avg));
      add({ severity: mo.imbalance > 12 ? "medium" : "low", area: "Motors", title: `Motor ${hi + 1} works ${f0(mo.imbalance)}% harder than motor ${lo + 1}`, detail: `Average outputs: ${mo.avg.map((v, i) => `M${i + 1} ${f0(v)}%`).join(", ")}.`, actions: ["Check the centre of gravity (battery position) and look for a damaged prop or tired motor on the busy corner.", "A small constant imbalance from the camera or battery weight is normal."] });
    }

    // ---------- TPA ----------
    if (an.tpa.hiRms != null && an.tpa.midRms != null && an.tpa.hiSec > 2 && an.tpa.hiRms > 2.2 * an.tpa.midRms && an.tpa.hiRms > 4) {
      add({ severity: "medium", area: "PID", title: "Oscillation grows at high throttle", detail: `Tracking wobble is ${f1(an.tpa.hiRms)}°/s above 70% throttle vs ${f1(an.tpa.midRms)}°/s mid-throttle.`, actions: ["Increase TPA so PIDs drop more at high throttle."], cli: [`set tpa_rate = ${clamp((cfg.tpaRate ?? 65) + 10, 0, 100)}`, `set tpa_breakpoint = ${clamp((cfg.tpaBreakpoint ?? 1350) - 50, 1000, 2000)}`] });
    }

    // ---------- I-term / CG ----------
    if (an.iterm[1] != null && Math.abs(an.iterm[1]) > 25) add({ severity: "low", area: "Build", title: "Constant pitch I-term offset", detail: `Pitch I-term averages ${f0(an.iterm[1])} during the flight, which means the quad constantly fights a pitch torque.`, actions: ["Usually the centre of gravity is off fore/aft. Move the battery a little to balance it."] });

    // ---------- Safety rails ----------
    // 0) hardware first: when the gyro is very noisy or motor noise gets through the RPM filter, never raise gains or cut filtering
    const hwProblem = worstG > 4 || (worstU != null && worstU > 40) || (motorPeak && rpmOn && worstU != null && worstU > 15 && gyroLoud);
    if (hwProblem) {
      let held = false;
      for (const m of mult) for (const k of ["P", "I", "D", "F"]) if (m[k] > 1) { m[k] = 1; held = true; }
      for (let k = filterCli.length - 1; k >= 0; k--) { const mm = /= (\d+)/.exec(filterCli[k]); const cur = /gyro/.test(filterCli[k]) ? sl.gyroMult : sl.dtermMult; if (mm && cur != null && +mm[1] > cur) filterCli.splice(k, 1); }
      for (const f of findings) if (f.actions.some(a => /^Raise|room for more D/.test(a))) { f.actions = f.actions.filter(a => !/room for more D/.test(a)); f.actions.unshift("On hold: fix the noise problem first, then re-log. Adding gain to a vibrating quad heats motors."); }
      add({ severity: "high", area: "Safety", title: "Fix the hardware before changing the tune", detail: `This quad is vibrating far more than normal (gyro ${f1(worstG)}°/s after filtering${worstU != null ? `, ${f0(worstU)}°/s before` : ""}). That usually means a damaged prop, bent motor shaft, worn bearing or something loose${held ? ", so Tune Lab has held back every gain increase" : ""}.`, actions: ["Swap all four props for fresh ones, check each motor spins freely and quietly by hand, and tighten the stack, motor and arm screws.", "Fly again and load the new log. Tuning advice is only reliable once the noise is back to normal."] });
    }
    // 1) no single increase above +10% per pack; decreases limited to -20%
    for (const m of mult) for (const k of ["P", "I", "D", "F"]) m[k] = clamp(m[k], 0.8, 1.1);
    // 2) hard ceiling: never more than +30% above the first tune seen for this craft
    const base = opts.baseline; let capped = false;
    if (base) for (const a of [0, 1, 2]) for (const k of ["P", "I", "D", "F"]) {
      const b = base[a] && base[a][k], cur = cfg.pids[a][k];
      if (!b || !cur || mult[a][k] <= 1) continue;
      const lim = b * 1.3 / cur; if (mult[a][k] > lim) { mult[a][k] = Math.max(1, lim); capped = true; }
    }
    if (capped) add({ severity: "medium", area: "Safety", title: "Safety limit reached — some increases were held back", detail: "Your gains are now 30% or more above the first tune Tune Lab saw for this quad. Pushing further usually means a mechanical problem (props, motors, soft mounting) rather than a tuning one.", actions: ["Inspect the hardware before raising gains further.", "If you've deliberately retuned from scratch, use 'Reset safety baseline' on the What to change tab."] });
    // ---------- Build-class rules (approximate) ----------
    const extraCli = [];
    const pidOnly = mult.every(m => ["P", "I", "D", "F"].every(k => Math.abs(m[k] - 1) < 0.04));
    const slidersOn = cfg.simplified > 0 && sl.master != null && slidersSync;
    // lifters / cruisers: D-max is the friend; fold a roll/pitch D raise into D-max where the slider exists
    if (!hwProblem && noiseKnown) {
      if (power === "lifter" && slidersOn && sl.dmax != null && (mult[0].D > 1.04 || mult[1].D > 1.04) && !(mult[0].D < 0.96 || mult[1].D < 0.96)) {
        mult[0].D = 1; mult[1].D = 1; if (!dmaxWant.length) dmaxWant.push(0);
        for (const f of findings) if (f.actions.some(x => /Raise .*\bD\b/.test(x))) f.actions.push("This quad responds slowly (lifter/cruiser class), so the patch raises D-max (dynamic damping) instead of base D: you get the damping on big moves without the extra motor heat in cruise.");
      }
      if (dmaxWant.length && (mult[0].D > 1.04 || mult[1].D > 1.04)) dmaxWant.length = 0; // one damping increase per pack
      if (dmaxWant.length) {
        if (slidersOn && sl.dmax != null) extraCli.push(`set ${sl.dmaxKey} = ${step(sl.dmax, 1.1)}`);
        else if (cfg.dmaxGain != null && cfg.simplified === 0) extraCli.push(`set d_max_gain = ${clamp(cfg.dmaxGain + 5, 0, 100)}`);
      }
    }
    if (power === "lifter") {
      const iSym = [0, 1].some(a => an.step[a] && conf[a] !== "low" && (an.step[a].metrics.steady < 0.92 || an.step[a].metrics.wobble > 6)) || (an.iterm[1] != null && Math.abs(an.iterm[1]) > 15);
      if (iSym) add({ severity: "low", area: "PID", title: "Slow-responding build: give the I-term some attention", detail: `This quad takes about ${f0(d50)} ms to reach 50% of a small stick move, which is lifter / cruiser territory. These builds lean on I-term to hold attitude, and on anti-gravity through throttle changes.`, actions: [cfg.itermRelaxCutoff != null && cfg.itermRelaxCutoff > 10 ? `Try iterm_relax_cutoff = 10 (now ${cfg.itermRelaxCutoff}); heavier quads usually want 7–10.` : "Keep iterm_relax_cutoff around 7–10.", cfg.antiGravity != null ? `If it dips or drifts on throttle changes, raise anti_gravity_gain a step (now ${cfg.antiGravity}).` : "If it dips or drifts on throttle changes, raise anti-gravity a step.", "Not in the patch: change one at a time and compare logs."] });
    }
    // master multiplier from peak motor use in clean snap moves (target 65–85%)
    const smu = an.snapMotor; let mm = null;
    if (smu && smu.median != null && smu.events >= 6 && (conf[0] === "high" || conf[1] === "high")) {
      const sat = an.motors.satPct > 3;
      if (smu.median > 85) {
        const inPatch = pidOnly && sat;
        if (inPatch) mm = 0.95;
        add({ severity: "low", area: "PID", title: "Motors run out of headroom in snap moves", detail: `Across ${smu.events} snap rolls and flips (throttle under 70%), the busiest motor peaked at ${f0(smu.median)}% (median). Around 65–85% leaves the PID loop room to correct.`, actions: [inPatch ? "Lower the master multiplier by 5% (in the patch)." : "Optional: lower the master multiplier ~5%. Left out of the patch" + (sat ? " because other PID changes come first — revisit after those." : " because the motors don't saturate much overall.")] });
      } else if (smu.median < 65) {
        let baseOk = true; const b = opts.baseline;
        if (b) for (const a of [0, 1, 2]) for (const k of ["P", "D"]) { const bb = b[a] && b[a][k], cur = cfg.pids[a][k]; if (bb && cur && cur * 1.05 > bb * 1.3) baseOk = false; }
        const inPatch = pidOnly && noiseKnown && !hwProblem && baseOk;
        if (inPatch) mm = 1.05;
        add({ severity: "low", area: "PID", title: "Lots of motor headroom left in snap moves", detail: `Across ${smu.events} snap rolls and flips, the busiest motor only peaked at ${f0(smu.median)}% (median). Under ~65% means the tune can usually take more overall gain.`, actions: [inPatch ? "Raise the master multiplier by 5% (in the patch). Check motor temps after the next pack." : hwProblem ? "On hold: fix the hardware first." : !noiseKnown ? "Not in the patch: this log can't show high-frequency noise. Re-log at 2 kHz with unfiltered gyro first." : "Optional: raise the master multiplier ~5% once the other changes are flown."] });
      }
    }
    if (mm != null && !slidersOn) for (const m of mult) for (const k of ["P", "I", "D", "F"]) m[k] *= mm;

    if (!noiseKnown) dq.push({ level: "warn", text: "Safety: this log can't show high-frequency noise, so Tune Lab won't suggest adding D or reducing filtering from it. Log at 2 kHz with unfiltered gyro to unlock those suggestions." });

    // ---------- Build CLI ----------
    const pidCli = buildPidCli(fl, mult, fw, conf, slidersSync);
    if (mm != null && slidersOn) {
      const nv = Math.max(10, step(sl.master, mm));
      if (nv !== sl.master) { pidCli.lines.push(`set simplified_master_multiplier = ${nv}`); pidCli.needsApply = true; const r = nv / sl.master; for (const row of pidCli.table) for (const k of ["P", "I", "D", "F", "Dmin", "Dmax"]) if (row.next[k] != null) row.next[k] = Math.round(row.next[k] * r); }
    }
    if (extraCli.some(l => l.includes("simplified_"))) pidCli.needsApply = true;

    if (!slidersSync) {
      const jumps = drift.map(d => ({ ...d, pc: d.have ? Math.round((d.want / d.have - 1) * 100) : null })).sort((x, y) => Math.abs(y.pc ?? 999) - Math.abs(x.pc ?? 999));
      const list = jumps.slice(0, 4).map(d => `${d.name} ${d.have} → ${d.want}${d.pc != null ? ` (${d.pc > 0 ? "+" : ""}${d.pc}%)` : ""}`).join(", ") + (jumps.length > 4 ? ` and ${jumps.length - 4} more` : "");
      const pidDrift = drift.some(d => !/lowpass/.test(d.name));
      add({ severity: "high", area: "Safety", title: pidDrift ? "Your PID sliders don't match your PIDs" : "Your filter sliders don't match your filters", detail: `The sliders are switched on, but the quad isn't flying what they say. Running "simplified_tuning apply" (or touching a slider in Configurator) would change: ${list}. That's on top of any step suggested here.`, actions: ["The patch leaves the sliders alone and sets values directly instead, so only the suggested change happens.", `Don't move the sliders in Configurator afterwards. Either set them back to match what you fly, or turn them off${pidDrift ? " (set simplified_pids_mode = OFF)" : ""} if you tune by hand.`] });
    }

    // ---------- Scores ----------
    const trackScore = stepScores.length ? stepScores.reduce((x, y) => x + y, 0) / stepScores.length : null;
    const noiseScore = (0.6 * (gDb != null ? sc(gDb, -34, -20) : sc(worstG, 1, 6)) + 0.4 * sc(worstD, 4, 16));
    const propScore = pw.rmsDps != null && pw.events >= 3 ? sc(pw.rmsDps, 3, 14) : null;
    const motorScore = clamp(100 - Math.max(0, mo.satPct - 1) * 6 - Math.max(0, mo.imbalance - 5) * 3, 0, 100);
    const parts = [[trackScore, 0.4], [noiseScore, 0.3], [propScore, 0.15], [motorScore, 0.15]].filter(p => p[0] != null);
    const wsum = parts.reduce((s, p) => s + p[1], 0);
    const overall = trackScore == null ? null : parts.reduce((s, p) => s + p[0] * p[1], 0) / wsum; // no step data = no honest overall score

    const order = { high: 0, medium: 1, low: 2, info: 3 };
    findings.sort((a, b) => (order[a.severity] - order[b.severity]) || ((b.area === "Safety") - (a.area === "Safety")));
    if (!findings.some(f => f.severity === "high" || f.severity === "medium")) add(findings.some(f => f.lowConfidence) ? { severity: "info", area: "Summary", title: "No major problems — but fly a harder pack to confirm", detail: "Nothing serious stands out, but there wasn't enough stick input to judge the PID tune with confidence.", actions: ["Fly a 60–90 s pack with snap rolls, flips, punch-outs and throttle chops, then load that log."] } : { severity: "info", area: "Summary", title: "This tune is in good shape", detail: "No significant issues found. Any changes below are fine-tuning.", actions: ["Fly a couple more packs to confirm, then try the small tweaks if you want more."] });

    const allCli = [];
    const dqCli = dq.flatMap(d => d.cli || []);
    const findingCli = findings.flatMap(f => f.cli || []);
    let merged = [...new Set([...pidCli.lines, ...extraCli, ...filterCli, ...findingCli])];
    if (!slidersSync) merged = merged.filter(l => !/^set simplified_/.test(l)); // never apply out-of-sync sliders
    // any slider line only takes effect after "simplified_tuning apply" (PID and filter sliders alike)
    if (merged.length) { allCli.push(...merged); if (slidersSync && merged.some(l => /^set simplified_/.test(l))) allCli.push("simplified_tuning apply"); }
    const logCli = [...new Set(dqCli)];

    return {
      fw, scores: { overall, tracking: trackScore, noise: noiseScore, propwash: propScore, motors: motorScore },
      build: { user: { prop: uProp, blades: uBlades, auw: +ub.auw || null }, hoverHz: an.build ? an.build.hoverHz : null, hzSource: an.build ? an.build.hzSource : null, size: an.build ? an.build.size : null, d50, power, snapMotor: smu || null, masterStep: mm },
      findings, dataQuality: dq, mult, confidence: conf, noiseKnown, capped, hwProblem, pidTable: pidCli.table, cli: allCli, logCli, pidMode: pidCli.mode,
    };
  }

  // What Betaflight 4.3+ would set if "simplified_tuning apply" ran now (config/simplified_tuning.c), against what the quad flew.
  // Returns every P, I, D, FF and filter value that would jump, not just the one being tuned.
  function sliderDrift(cfg, fw) {
    const sl = cfg.sliders, out = []; if (!fw.ge43) return out;
    const chk = (name, have, want, slack) => { if (have == null || !isFinite(want)) return; if (Math.abs(have - want) > Math.max(slack, want * 0.05)) out.push({ name, have, want: Math.round(want) }); };
    if (cfg.simplified > 0 && sl.master != null && sl.pi != null) {
      const g = v => (v ?? 100) / 100, m = g(sl.master), dG = g(sl.d), dm = g(sl.dmax);
      const P = [45, 47, 45], I = [80, 84, 80], F = [120, 125, 120], Dlo = [30, 34, 0], Dhi = [40, 46, 0];
      for (let a = 0; a <= Math.min(2, cfg.simplified); a++) {
        const p = cfg.pids[a], pp = a === 1 ? g(sl.pitchPI) : 1, pd = a === 1 ? g(sl.pitchD) : 1, n = AX[a], lim = v => Math.min(250, v);
        chk(`${n} P`, p.P, lim(P[a] * m * g(sl.pi) * pp), 1.5); chk(`${n} I`, p.I, lim(I[a] * m * g(sl.pi) * g(sl.i) * pp), 1.5);
        if (p.F != null && sl.ff != null) chk(`${n} FF`, p.F, F[a] * m * pp * g(sl.ff), 2);
        if (!Dlo[a] || sl.d == null) continue;
        const lo = lim(Dlo[a] * m * dG * pd), hi = lim((Dlo[a] + (Dhi[a] - Dlo[a]) * dm) * m * dG * pd);
        if (fw.modern2025) { chk(`${n} D`, p.D, lo, 1.5); chk(`${n} D max`, p.Dmax, hi, 1.5); } else if (p.Dmin != null) { chk(`${n} D min`, p.Dmin, lo, 1.5); chk(`${n} D`, p.D, hi, 1.5); }
      }
    }
    const L = cfg.lpf || {}; // a filter that is switched off (0) stays off
    const filt = (on, mult, pre, st, dyn, st2, d) => { if (on !== 1 || mult == null) return; const k = mult / 100; if (dyn && dyn[0]) { chk(`${pre} lowpass 1 min`, dyn[0], d[0] * k, 2); chk(`${pre} lowpass 1 max`, dyn[1], d[1] * k, 2); } if (st) chk(`${pre} lowpass 1`, st, d[0] * k, 2); if (st2) chk(`${pre} lowpass 2`, st2, d[2] * k, 2); };
    filt(sl.gyroFilter, sl.gyroMult, "gyro", L.g1, L.g1dyn, L.g2, [250, 500, 500]);
    filt(sl.dtermFilter, sl.dtermMult, "D-term", L.d1, L.d1dyn, L.d2, [75, 150, 150]);
    return out;
  }
  // new slider value for "current x k": rounds to 5 like Configurator, but never lets rounding push past k
  function step(cur, k) { const v = cur * k, n = r5(v); return clamp(k > 1 ? (n <= v + 1e-6 && n > cur ? n : Math.floor(v + 1e-6)) : (Math.abs(n / cur - k) <= 0.012 ? n : Math.round(v)), 0, 200); }

  function cap(s) { return s[0].toUpperCase() + s.slice(1); }

  function buildPidCli(fl, mult, fw, conf, slidersSync = true) {
    const cfg = fl.cfg; const lines = []; const table = [];
    const sl = cfg.sliders;
    const changed = (m) => Math.abs(m - 1) >= 0.04;
    // Proposed absolute values (for display) regardless of mode
    for (const a of [0, 1, 2]) {
      const p = cfg.pids[a], m = mult[a];
      const row = { axis: AX[a], cur: { ...p }, next: {} };
      row.next.P = Math.round(p.P * m.P); row.next.I = Math.round(p.I * m.I); row.next.D = Math.round(p.D * m.D);
      row.next.F = p.F != null ? Math.round(p.F * m.F) : null;
      row.next.Dmin = p.Dmin != null ? Math.round(p.Dmin * m.D) : null; row.next.Dmax = p.Dmax != null ? Math.round(p.Dmax * m.D) : null;
      row.mult = m; table.push(row);
    }
    if (cfg.simplified > 0 && sl.master != null && slidersSync) {
      // Express as slider changes. Roll sets the main slider, the pitch slider carries the difference, and every
      // product of sliders (master PI also drives I, pitch PI also drives pitch I and FF) stays inside +10%.
      if (![0, 1].some(a => conf[a] !== "low" && conf[a] !== "none")) return { lines, table, mode: "sliders", needsApply: false };
      const set = (name, cur, k) => { if (!cur || !changed(k)) return 1; const nv = step(cur, k); if (nv === cur) return 1; lines.push(`set ${name} = ${nv}`); return nv / cur; };
      const MAX = 1.1001, r = mult[0], p = mult[1];
      const split = (k, ratioCur) => { // [main slider, pitch slider]
        if (Math.abs(p[k] / r[k] - 1) < 0.04) return [Math.min(r[k], p[k]) < 1 ? Math.max(r[k], p[k]) : Math.min(r[k], p[k]), 1];
        return ratioCur ? [r[k], clamp(p[k] / r[k], 0.8, 1.1)] : [Math.min(r[k], p[k]), 1];
      };
      const [dK, dP] = split("D", sl.pitchD), [pK, pP] = split("P", sl.pitchPI);
      const gD = set("simplified_d_gain", sl.d, dK); set("simplified_pitch_d_gain", sl.pitchD, Math.min(dP, MAX / gD));
      const gP = set("simplified_pi_gain", sl.pi, pK), gPP = set("simplified_pitch_pi_gain", sl.pitchPI, Math.min(pP, MAX / gP));
      const iK = (r.I + p.I) / 2, fK = (r.F + p.F) / 2;
      if (changed(iK)) set("simplified_i_gain", sl.i, Math.min(iK, 1.1 / (gP * Math.max(1, gPP))));
      if (changed(fK)) set("simplified_feedforward_gain", sl.ff, Math.min(fK, 1.1 / Math.max(1, gPP)));
      // yaw is only in RPY mode; if changes requested on yaw with RP mode, use raw
      if (cfg.simplified === 1) { const m = mult[2]; const p = cfg.pids[2]; if (changed(m.P)) lines.push(`set p_yaw = ${Math.round(p.P * m.P)}`); if (changed(m.I)) lines.push(`set i_yaw = ${Math.round(p.I * m.I)}`); }
      // Recompute the table to show the actual effect of the slider moves
      const ratio = (name, cur) => { const l = lines.find(x => x.startsWith(`set ${name} =`)); return l && cur ? +l.split("=")[1] / cur : 1; };
      const rD = ratio("simplified_d_gain", sl.d), rPI = ratio("simplified_pi_gain", sl.pi), rI = ratio("simplified_i_gain", sl.i), rF = ratio("simplified_feedforward_gain", sl.ff), rPD = ratio("simplified_pitch_d_gain", sl.pitchD), rPP = ratio("simplified_pitch_pi_gain", sl.pitchPI);
      const axesAffected = cfg.simplified === 2 ? [0, 1, 2] : [0, 1];
      for (const row of table) {
        const a = AX.indexOf(row.axis), p = row.cur;
        if (!axesAffected.includes(a)) continue;
        const pd = a === 1 ? rPD : 1, pp = a === 1 ? rPP : 1;
        row.next.P = Math.round(p.P * rPI * pp); row.next.I = Math.round(p.I * rPI * rI * pp); row.next.D = Math.round(p.D * rD * pd);
        row.next.F = p.F != null ? Math.round(p.F * rF * pp) : null;
        if (p.Dmin != null) row.next.Dmin = Math.round(p.Dmin * rD * pd); if (p.Dmax != null) row.next.Dmax = Math.round(p.Dmax * rD * pd);
      }
      return { lines, table, mode: "sliders", needsApply: lines.some(l => l.includes("simplified_")) };
    }
    for (const a of [0, 1, 2]) {
      const p = cfg.pids[a], m = mult[a], n = AX[a];
      if (changed(m.P)) lines.push(`set p_${n} = ${Math.round(p.P * m.P)}`);
      if (changed(m.I)) lines.push(`set i_${n} = ${Math.round(p.I * m.I)}`);
      if (changed(m.D) && p.D > 0) {
        lines.push(`set d_${n} = ${Math.round(p.D * m.D)}`);
        if (fw.modern2025 && p.Dmax) lines.push(`set d_max_${n} = ${Math.round(p.Dmax * m.D)}`);
        else if (!fw.modern2025 && p.Dmin) lines.push(`set d_min_${n} = ${Math.round(p.Dmin * m.D)}`);
      }
      if (changed(m.F) && p.F) lines.push(`set f_${n} = ${Math.round(p.F * m.F)}`);
    }
    return { lines, table, mode: "raw", needsApply: false };
  }

  return { advise, AX };
})();
if (typeof module !== "undefined") module.exports = ADV;
