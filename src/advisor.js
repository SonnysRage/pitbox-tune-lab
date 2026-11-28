/* ============================================================
 * Tuning advisor: turns analysis into ranked, actionable advice
 * and a ready-to-paste Betaflight CLI block.
 * ============================================================ */
const ADV = (() => {
  const AX = ["roll", "pitch", "yaw"];
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const r5 = v => Math.round(v / 5) * 5;
  // Round a scaled gain toward the current value so rounding can never push a change past its cap
  // (increases round down, decreases round up). step = 1 for raw PIDs, 5 for simplified sliders.
  const scaleSafe = (cur, m, step = 1) => {
    if (cur == null) return cur;
    const v = cur * m / step;
    return (m > 1 ? Math.floor(v + 1e-9) : m < 1 ? Math.ceil(v - 1e-9) : Math.round(v)) * step;
  };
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
    const ffOn = cfg.pids.some(p => p.F > 0) || fl.pidF.some(x => x);

    // ---------- Data quality ----------
    const dq = [];
    if (an.durationSec < 20) dq.push({ level: "warn", text: `Only ${f0(an.durationSec)} s of flight found — fly at least 60–90 s for reliable results.` });
    if (fl.fs < 900) dq.push({ level: "warn", text: `Log rate is ${f0(fl.fs)} Hz, so frequencies above ${f0(fl.fs / 2)} Hz are invisible. Log at 2 kHz for full noise analysis.`, cli: fw.ge43 ? ["set blackbox_sample_rate = 1/2"] : [] });
    if (!fl.gyroUnfilt) dq.push({ level: "warn", text: fw.modern2025 ? "No unfiltered gyro in this log. Enable the 'Gyro (unfiltered)' field on the Blackbox tab so noise sources and filter delay can be measured." : "No unfiltered gyro in this log. Set debug mode to GYRO_SCALED so noise sources and filter delay can be measured.", cli: fw.modern2025 ? [] : ["set debug_mode = GYRO_SCALED"] });
    const stickMax = Math.max(an.stickActivity[0], an.stickActivity[1]);
    if (stickMax < 80) dq.push({ level: "warn", text: `Very little stick input (peak ~${f0(stickMax)}°/s). Step-response results need snap rolls, flips and sharp stick moves.` });
    if (fl.spSource !== "logged") dq.push({ level: "info", text: "Setpoint was reconstructed from rcCommand and rates (older firmware). Step response is still valid but slightly less precise." });
    if (fl.stats && fl.stats.corrupt > 50) dq.push({ level: "warn", text: `${fl.stats.corrupt} corrupt frames were skipped. The log may have dropouts — try a lower logging rate or check the flash/SD.` });

    // ---------- Per-axis PID analysis ----------
    const mult = AX.map(() => ({ P: 1, I: 1, D: 1, F: 1, why: { P: [], I: [], D: [], F: [] } }));
    const noiseD = an.noise.dtermHF; // D-term HF RMS
    const noiseKnown = fl.fs >= 900 && !!fl.gyroUnfilt; // low-rate logs hide motor noise, so never add D or remove filtering on them
    const dNoisy = a => !noiseKnown || (noiseD[a] != null && noiseD[a] > 7);
    const dVeryNoisy = a => noiseD[a] != null && noiseD[a] > 11;
    const noD = a => !noiseKnown ? ` This log can't show high-frequency noise (${Math.round(fl.fs)} Hz${fl.gyroUnfilt ? "" : ", no unfiltered gyro"}), so adding D isn't safe to suggest. Re-log at 2 kHz with unfiltered gyro to unlock it.` : ` D-term noise ${f1(noiseD[a])} is high, so adding D would heat the motors.`;
    const stepScores = [];

    const conf = AX.map((_, a) => { const st = an.step[a]; if (!st) return "none"; const act = an.stickActivity[a]; return st.n >= 40 && act >= 150 ? "high" : st.n >= 20 && act >= 60 ? "medium" : "low"; });
    const multSnapshot = () => mult.map(m => ({ P: m.P, I: m.I, D: m.D, F: m.F }));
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
        if (m.steady < 0.88) { mult[a].I *= 1.1; mult[a].why.I.push("yaw undershoot"); add({ severity: "low", area: "Yaw", axis: a, title: "Yaw settles short of target", detail: ev, actions: ["Raise yaw I by about 10% so yaw holds heading through throttle changes."] }); }
        if (conf[a] === "low") { Object.assign(mult[a], before); for (let k = nFind; k < findings.length; k++) { findings[k].lowConfidence = true; findings[k].severity = "low"; } }
        continue;
      }

      // Clearly under-damped: a real bounce-back. Clean overshoot with almost no bounce is feedforward.
      // In between is a grey zone where packs from the same quad land either side of the line, so we give
      // one gentle step that agrees with both diagnoses instead of flip-flopping between D and FF.
      const underDamped = m.bounce > 8 || (m.overshoot > osLimit * 1.6 && m.bounce > 7);
      const borderline = !underDamped && m.overshoot > osLimit * 1.3 && m.bounce > 3;
      if (borderline) {
        const sev = m.overshoot > osLimit * 3 ? "medium" : "low";
        const dNext = dNoisy(a) ? `lower ${name} P by about 8% (${noiseKnown ? "D-term is already noisy" : "this log can't show whether more D is safe"})` : `raise ${name} D by about 10%`;
        if (ffOn) { mult[a].F *= 0.95; mult[a].why.F.push("borderline overshoot"); }
        add({ severity: sev, area: "PID", axis: a, title: `${cap(name)} overshoots with a small bounce (borderline)`, detail: ev + " This sits between clean feedforward overshoot and an under-damped bounce, so packs can land either side of the line. Start with the gentlest fix.", actions: [ffOn ? `Lower ${name} feedforward by about 5% and fly a pack.` : `Fly one more hard pack to confirm before changing anything.`, `If the bounce-back is still there afterwards, ${dNext}.`] });
      } else if (underDamped) {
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
        mult[a].F *= m.overshoot > osLimit * 2 ? 0.8 : 0.9; mult[a].why.F.push("smooth overshoot");
        add({ severity: m.overshoot > osLimit * 2 ? "medium" : "low", area: "PID", axis: a, title: `${cap(name)} overshoots cleanly (feedforward-driven)`, detail: ev + " The overshoot decays smoothly with little bounce, which points at feedforward rather than a P/D imbalance.", actions: [`Lower ${name} feedforward by ${m.overshoot > osLimit * 2 ? 20 : 10}% for a crisper stop. Leave it if you like the snappy feel.`] });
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
    const simpFilters = sl.gyroFilter === 1 && sl.gyroMult != null;
    const pk = an.peaks;
    const motorPeak = pk.slice(0, 2).some(p => p.type === "motor" && p.strongFrac > 0.4);
    const fixedPk = pk.slice(0, 2).find(p => p.type === "fixed" && p.strongFrac > 0.5 && p.meanF > 70);
    const rpmOn = cfg.dshotBidir === 1 && (cfg.rpmHarmonics == null || cfg.rpmHarmonics > 0);

    if (worstG > 4 || worstD > 11) {
      add({ severity: "high", area: "Noise", title: "Filtered gyro / D-term is noisy — motors will run hot", detail: `Filtered gyro noise ${f1(worstG)}°/s RMS above 80 Hz, D-term noise ${f1(worstD)}. Healthy is under ~2°/s and ~6.`, actions: ["Check for bent props, loose motor screws, a loose stack or a flapping antenna/strap first. Filters can't fix mechanical problems.", simpFilters ? "Then lower the gyro and D-term filter sliders by ~20% (more filtering)." : "Then lower gyro_lpf1 / dterm_lpf1 cutoffs by ~20%.", "Feel the motors after a 30 s hover. If they're hot, land and fix noise before flying hard."] });
      if (simpFilters) { filterCli.push(`set simplified_gyro_filter_multiplier = ${clamp(r5((sl.gyroMult || 100) * 0.8), 10, 200)}`); if (sl.dtermMult != null) filterCli.push(`set simplified_dterm_filter_multiplier = ${clamp(r5((sl.dtermMult || 100) * 0.8), 10, 200)}`); }
    } else if (worstG > 2.2 || worstD > 7) {
      add({ severity: "medium", area: "Noise", title: "Noise is a bit elevated", detail: `Filtered gyro noise ${f1(worstG)}°/s RMS, D-term ${f1(worstD)}.`, actions: ["Inspect props and motor bells. A small filter increase (slider -10%) will cool things down if the hardware is fine."] });
    }

    if (motorPeak && !rpmOn && fl.isBF) {
      const p = pk.find(x => x.type === "motor");
      add({ severity: "high", area: "Filters", title: "Motor noise tracks throttle, but the RPM filter is off", detail: `The main noise peak moves with throttle (correlation ${f1(p.corr)}, ~${f0(p.meanF)} Hz average). That's motor noise, and the RPM filter removes it with almost no delay.`, actions: ["Enable bidirectional DShot and the RPM filter (needs BLHeli_32, Bluejay or AM32 ESCs).", "Check motor_poles matches your motors (usually 14 for 22xx–28xx)."], cli: fw.ge43 ? ["# WARNING: only if your ESCs support bidirectional DShot", "# WARNING: (BLHeli_32, Bluejay or AM32). If not, the quad", "# WARNING: won't arm - undo with: set dshot_bidir = OFF", "set dshot_bidir = ON", "set rpm_filter_harmonics = 3", `set motor_poles = ${cfg.motorPoles || 14}`] : ["# WARNING: only if your ESCs support bidirectional DShot", "# WARNING: (BLHeli_32, Bluejay or AM32). If not, the quad", "# WARNING: won't arm - undo with: set dshot_bidir = OFF", "set dshot_bidir = ON", "set gyro_rpm_notch_harmonics = 3", `set motor_poles = ${cfg.motorPoles || 14}`] });
    } else if (motorPeak && rpmOn && worstU != null && worstU > 15) {
      add({ severity: "medium", area: "Filters", title: "Strong motor noise despite the RPM filter", detail: `Unfiltered gyro noise ${f1(worstU)}°/s RMS, peak tracking throttle at ~${f0(pk[0].meanF)} Hz.`, actions: ["Likely a damaged prop, bent motor shaft or worn bearing. Spin each motor by hand and swap props.", "Confirm motor_poles is correct — a wrong value makes the RPM filter miss its target."] });
    }

    if (fixedPk) {
      const f = fixedPk.meanF, dn = cfg.dynNotch;
      const covered = dn.min != null && dn.max != null && dn.min <= f * 0.85 && dn.max >= f * 1.15;
      add({ severity: covered ? "low" : "medium", area: "Filters", title: `Frame resonance at ~${f0(f)} Hz`, detail: `A noise peak stays near ${f0(f)} Hz whatever the throttle, so it's mechanical (frame arm, stack or camera) rather than motor RPM. Dynamic notch range is ${dn.min ?? "?"}–${dn.max ?? "?"} Hz${covered ? " and covers it" : " and does NOT cover it"}.`, actions: covered ? ["The dynamic notch should catch this. Soft-mounting the stack or tightening arm screws will reduce it further."] : ["Widen the dynamic notch range to cover this peak."], cli: covered ? [] : [`set dyn_notch_min_hz = ${clamp(Math.min(dn.min || 9999, Math.round(f * 0.8 / 5) * 5), 60, 250)}`, `set dyn_notch_max_hz = ${Math.max(dn.max || 0, Math.round(f * 1.25 / 10) * 10)}`] });
    }

    // filter latency opportunity
    if (an.filterDelay && worstG < 1.2 && worstD < 5 && (worstU == null || worstU < 10)) {
      const fd = Math.max(an.filterDelay[0], an.filterDelay[1]);
      if (fd > 1.8) {
        add({ severity: "low", area: "Filters", title: "Clean quad — you can filter less for a sharper feel", detail: `Gyro filtering adds ~${fd.toFixed(1)} ms of delay, but the filtered signal is very clean (${f1(worstG)}°/s). There's headroom to cut filtering.`, actions: [simpFilters ? "Raise the gyro filter slider ~10% and the D-term slider ~5%, then check motor temps." : "Raise gyro_lpf1_static_hz ~10%, then check motor temps.", "Raise in small steps. Stop if motors come down warm or you hear a high-pitched whine."] });
        if (simpFilters) { filterCli.push(`set simplified_gyro_filter_multiplier = ${clamp(r5((sl.gyroMult || 100) * 1.1), 10, 200)}`); if (sl.dtermMult != null) filterCli.push(`set simplified_dterm_filter_multiplier = ${clamp(r5((sl.dtermMult || 100) * 1.05), 10, 200)}`); }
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
    if (!noiseKnown) dq.push({ level: "warn", text: "Safety: this log can't show high-frequency noise, so Tune Lab won't suggest adding D or reducing filtering from it. Log at 2 kHz with unfiltered gyro to unlock those suggestions." });

    // ---------- Build CLI ----------
    // Highest increase allowed per axis/gain: +10% per pack, and never past +30% over the baseline tune
    const capUp = [0, 1, 2].map(a => { const o = {}; for (const k of ["P", "I", "D", "F"]) {
      const bv = base && base[a] && base[a][k], cur = cfg.pids[a][k];
      o[k] = Math.max(1, Math.min(1.1, bv && cur ? bv * 1.3 / cur : Infinity)); } return o; });
    const pidCli = buildPidCli(fl, mult, fw, conf, capUp);

    // ---------- Scores ----------
    const trackScore = stepScores.length ? stepScores.reduce((x, y) => x + y, 0) / stepScores.length : null;
    const noiseScore = (0.6 * sc(worstG, 1, 6) + 0.4 * sc(worstD, 3, 14));
    const propScore = pw.rmsDps != null && pw.events >= 3 ? sc(pw.rmsDps, 3, 14) : null;
    const motorScore = clamp(100 - Math.max(0, mo.satPct - 1) * 6 - Math.max(0, mo.imbalance - 5) * 3, 0, 100);
    const parts = [[trackScore, 0.4], [noiseScore, 0.3], [propScore, 0.15], [motorScore, 0.15]].filter(p => p[0] != null);
    const wsum = parts.reduce((s, p) => s + p[1], 0);
    const overall = parts.reduce((s, p) => s + p[0] * p[1], 0) / wsum;

    const order = { high: 0, medium: 1, low: 2, info: 3 };
    findings.sort((a, b) => order[a.severity] - order[b.severity]);
    if (!findings.some(f => f.severity === "high" || f.severity === "medium")) add(findings.some(f => f.lowConfidence) ? { severity: "info", area: "Summary", title: "No major problems — but fly a harder pack to confirm", detail: "Nothing serious stands out, but there wasn't enough stick input to judge the PID tune with confidence.", actions: ["Fly a 60–90 s pack with snap rolls, flips, punch-outs and throttle chops, then load that log."] } : { severity: "info", area: "Summary", title: "This tune is in good shape", detail: "No significant issues found. Any changes below are fine-tuning.", actions: ["Fly a couple more packs to confirm, then try the small tweaks if you want more."] });

    const allCli = [];
    const dqCli = dq.flatMap(d => d.cli || []);
    const findingCli = findings.flatMap(f => f.cli || []);
    const merged = [...new Set([...pidCli.lines, ...filterCli, ...findingCli])];
    if (merged.length) { allCli.push(...merged); if (pidCli.needsApply) allCli.push("simplified_tuning apply"); }
    const logCli = [...new Set(dqCli)];

    return {
      fw, scores: { overall, tracking: trackScore, noise: noiseScore, propwash: propScore, motors: motorScore },
      findings, dataQuality: dq, mult, confidence: conf, noiseKnown, capped, pidTable: pidCli.table, cli: allCli, logCli, pidMode: pidCli.mode,
    };
  }

  function cap(s) { return s[0].toUpperCase() + s.slice(1); }

  function buildPidCli(fl, mult, fw, conf, capUp) {
    const cfg = fl.cfg; const lines = []; const table = [];
    const sl = cfg.sliders;
    const changed = (m) => Math.abs(m - 1) >= 0.04;
    // Proposed absolute values (for display) regardless of mode
    for (const a of [0, 1, 2]) {
      const p = cfg.pids[a], m = mult[a];
      const row = { axis: AX[a], cur: { ...p }, next: {} };
      row.next.P = scaleSafe(p.P, m.P); row.next.I = scaleSafe(p.I, m.I); row.next.D = scaleSafe(p.D, m.D);
      row.next.F = p.F != null ? scaleSafe(p.F, m.F) : null;
      row.next.Dmin = p.Dmin != null ? scaleSafe(p.Dmin, m.D) : null; row.next.Dmax = p.Dmax != null ? scaleSafe(p.Dmax, m.D) : null;
      row.mult = m; table.push(row);
    }
    if (cfg.simplified > 0 && sl.master != null) {
      // Express as slider changes
      const rp = [0, 1];
      const okAx = [0, 1].filter(a => conf[a] !== "low" && conf[a] !== "none");
      if (!okAx.length) return { lines, table, mode: "sliders", needsApply: false };
      const avg = k => okAx.reduce((t, a) => t + mult[a][k], 0) / okAx.length;
      // Proposed slider values (sliders move in steps of 5), rounded toward the current value
      const SL = { d: "simplified_d_gain", pi: "simplified_pi_gain", i: "simplified_i_gain", ff: "simplified_feedforward_gain", pitchD: "simplified_pitch_d_gain", pitchPI: "simplified_pitch_pi_gain" };
      const sv = {}; for (const k in SL) sv[k] = sl[k];
      const prop = (k, m) => { if (sl[k] == null || !changed(m)) return; sv[k] = clamp(scaleSafe(sl[k], m, 5), 0, 200); };
      prop("d", avg("D")); prop("pi", avg("P")); prop("i", avg("I")); prop("ff", avg("F"));
      if (okAx.length === 2) { prop("pitchD", mult[1].D / mult[0].D); prop("pitchPI", mult[1].P / mult[0].P); }
      // Effective change each slider set makes to each axis
      const r = k => (sl[k] && sv[k] != null) ? sv[k] / sl[k] : 1;
      const axesAffected = cfg.simplified === 2 ? [0, 1, 2] : [0, 1];
      const eff = (a, k) => {
        const pp = a === 1 ? r("pitchPI") : 1, pd = a === 1 ? r("pitchD") : 1;
        return k === "D" ? r("d") * pd : k === "P" ? r("pi") * pp : k === "I" ? r("pi") * r("i") * pp : r("ff");
      };
      // Safety check: sliders combine (e.g. master D x pitch D), so make sure no axis is raised by more
      // than +10% this pack or past +30% over the baseline tune. Axes with a zero gain can't change.
      for (let guard = 0; guard < 40; guard++) {
        let fixed = false;
        for (const a of axesAffected) for (const k of ["P", "I", "D", "F"]) {
          if (!cfg.pids[a][k]) continue;
          const allowed = (capUp ? capUp[a][k] : 1.1) + 1e-9;
          if (eff(a, k) <= allowed) continue;
          // step the most specific slider that is raising this axis back by one notch
          const order = k === "D" ? (a === 1 ? ["pitchD", "d"] : ["d"]) : k === "P" ? (a === 1 ? ["pitchPI", "pi"] : ["pi"]) : k === "I" ? (a === 1 ? ["i", "pitchPI", "pi"] : ["i", "pi"]) : ["ff"];
          const key = order.find(x => r(x) > 1);
          if (!key) continue;
          sv[key] = Math.max(sl[key], sv[key] - 5); fixed = true;
        }
        if (!fixed) break;
      }
      for (const k in SL) if (sv[k] != null && sv[k] !== sl[k]) lines.push(`set ${SL[k]} = ${sv[k]}`);
      // yaw is only in RPY mode; if changes requested on yaw with RP mode, use raw
      if (cfg.simplified === 1) { const m = mult[2]; const p = cfg.pids[2]; if (changed(m.P)) lines.push(`set p_yaw = ${Math.round(p.P * m.P)}`); if (changed(m.I)) lines.push(`set i_yaw = ${Math.round(p.I * m.I)}`); }
      // Recompute the table to show the actual effect of the slider moves
      for (const row of table) {
        const a = AX.indexOf(row.axis), p = row.cur;
        if (!axesAffected.includes(a)) continue;
        // Display estimate of what Betaflight will compute from the sliders (the cap is enforced on the ratios above)
        const est = (v, k) => v == null ? v : Math.round(v * eff(a, k));
        row.next.P = est(p.P, "P"); row.next.I = est(p.I, "I"); row.next.D = est(p.D, "D");
        row.next.F = p.F != null ? est(p.F, "F") : null;
        if (p.Dmin != null) row.next.Dmin = est(p.Dmin, "D"); if (p.Dmax != null) row.next.Dmax = est(p.Dmax, "D");
      }
      return { lines, table, mode: "sliders", needsApply: lines.some(l => l.includes("simplified_")) };
    }
    for (const a of [0, 1, 2]) {
      const p = cfg.pids[a], m = mult[a], n = AX[a];
      if (changed(m.P)) lines.push(`set p_${n} = ${scaleSafe(p.P, m.P)}`);
      if (changed(m.I)) lines.push(`set i_${n} = ${scaleSafe(p.I, m.I)}`);
      if (changed(m.D) && p.D > 0) {
        lines.push(`set d_${n} = ${scaleSafe(p.D, m.D)}`);
        if (fw.modern2025 && p.Dmax) lines.push(`set d_max_${n} = ${scaleSafe(p.Dmax, m.D)}`);
        else if (!fw.modern2025 && p.Dmin) lines.push(`set d_min_${n} = ${scaleSafe(p.Dmin, m.D)}`);
      }
      if (changed(m.F) && p.F) lines.push(`set f_${n} = ${scaleSafe(p.F, m.F)}`);
    }
    return { lines, table, mode: "raw", needsApply: false };
  }

  return { advise, AX };
})();
if (typeof module !== "undefined") module.exports = ADV;
