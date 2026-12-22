<div align="center">

# PitBox Tune Lab

**A free Betaflight blackbox analyzer that tells you what to change.**

Drop in a `.bbl` / `.bfl` log and get a tune score, the problems in plain English, a ready-to-paste CLI patch and a 3D hologram replay of your flight. Then fly again and **prove the change worked** with a before & after comparison. It all runs in your browser — no install, no MATLAB Runtime, and your logs never leave your computer.

### [▶ Open PitBox Tune Lab](https://sonnysrage.github.io/pitbox-tune-lab/)

![PitBox Tune Lab analysing a Betaflight blackbox log](docs/images/hero.jpg)

</div>

---

## Why another blackbox tool?

Tools like PIDtoolbox and the Betaflight Blackbox Explorer show you the data. Then you still have to work out what the graphs mean and which number to change. Tune Lab does that last step for you:

| | Typical blackbox viewer | PitBox Tune Lab |
|---|---|---|
| Step response, spectrum, noise heatmaps | ✅ | ✅ |
| Says what's wrong in plain English | – | ✅ |
| Writes the Betaflight CLI changes for you | – | ✅ (sliders or raw PIDs, right names for your firmware) |
| Flags low-confidence results instead of guessing | – | ✅ |
| Safety limits on every change | – | ✅ (10% per pack, hardware check, slider check) |
| Before & after comparison with a verdict | – | ✅ |
| Shared community results | – | ✅ |
| 3D replay of the flight | – | ✅ |
| Reads logs straight off the quad over USB | – | ✅ |
| Writes the patch to the quad over USB, with an automatic backup | – | ✅ |
| Install needed | Desktop app / MATLAB Runtime | None — open a web page, install it as an app, or get the Android APK |

## What's new (December 2026)

- **Before & after.** Compare two flights to see whether a change actually worked: what changed, whether the suggested patch was applied, the step response overlaid, scores side by side and a verdict. It also warns when two packs were flown too differently to compare. [More below](#before--after-did-the-change-work)
- **Community results.** Share your before & after publicly and browse what worked for other pilots. [Shared results](https://github.com/SonnysRage/pitbox-tune-lab/issues?q=label%3Aresult)
- **Slider safety check.** If your PID sliders were changed but never applied, `simplified_tuning apply` would push every PID to what the sliders say. Tune Lab now spots that and sets the PIDs directly instead, so only the suggested change happens.
- **Noise judged in dB**, the way PIDtoolbox and Blackbox Explorer show it, so clean tunes are no longer flagged as noisy. *(Thanks to Volker for the feedback and test logs.)*
- **Advice sized to your quad:** prop speed, power class, small moves vs snaps, master multiplier and RPM filter weights, plus boxes for your prop size, blades and weight.
- **Propwash on the hologram**, with a button that jumps through the worst moments.
- **Send to quad**: writes the CLI patch over USB. It backs up your settings first, shows every change, checks each one, and only saves when you say so.
- **Read logs over USB** on PC and Android, **install it as an app** that works offline, or grab the **Android APK**.
- **Feedback button** that sends the stats of a flight where the advice looked wrong.

Featured in [UAV Tech's FPV News](https://www.youtube.com/shorts/x4VrJerCxMw).

## What to change, not just graphs

![Findings, step response and CLI patch](docs/images/advice.jpg)

Every finding shows the evidence behind it (overshoot %, bounce-back, noise levels, how many stick moves were averaged), what to do about it, and a CLI patch you copy straight into Betaflight's CLI tab.

The advisor is careful about conflicts. If your D-term is already noisy it will suggest lowering P instead of piling on more D. If you didn't move the sticks enough on an axis, it marks the result **low confidence** and leaves it out of the patch.

**It checks for:**

- **PID balance** — under-damped bounce-back, overshoot driven by feedforward, sluggish response, I-term not reaching target, roll vs pitch damping
- **Noise & filters** — motor noise that tracks throttle (and whether the RPM filter is on), frame resonance and whether your dynamic notch covers it, noisy D-term (hot motors), and clean builds that can run lighter filtering for less delay
- **Propwash** — oscillation after throttle chops, with dynamic idle / D-max suggestions
- **Motors** — saturation, one motor working harder than the others (CG, damaged prop, tired motor)
- **TPA** — oscillation that grows at high throttle
- **Your logging setup** — log rate too low, unfiltered gyro missing, not enough stick input, corrupt frames

**It sizes the advice to your quad.** From the log it estimates (roughly) what kind of build you fly and adjusts:

- **Prop speed** from RPM telemetry at hover. Fast-spinning small props get lighter filter changes; big slow props aren't pushed past the default filter slider.
- **Power class** from how fast the quad reaches 50% of a small stick move. Punchy builds handle overshoot with less feedforward; slow lifters and cruisers get D-max (dynamic damping) instead of base D, plus I-term / anti-gravity hints.
- **Small moves vs snaps.** Step response is split by stick rate: small moves (under 200°/s) judge P/D balance, snaps (over 400°/s) judge D-max and feedforward, and allow a bit more overshoot as long as it settles fast.
- **Master multiplier** from peak motor use in clean snap rolls and flips (aim for 65–85%).
- **RPM filter weights** suggestions for two- and three-blade props on clean quads (advice only, never in the patch).

You can also tell it your **prop size, blade count and all-up weight** at the top of the report. Prop size overrides the RPM guess, and blade count picks the right RPM filter weights.

| Small moves vs snaps | What it worked out about your quad |
|---|---|
| ![Step response split into small moves and snap moves](docs/images/snaps.jpg) | ![Estimated build: hover motor speed, props, response and peak motor use](docs/images/buildbox.jpg) |

Thanks to Volker for these ideas.

## Before & after: did the change work?

Fly a pack, apply the suggested change, fly the same kind of pack again, then open the **Before & after** tab and load the other log. Tune Lab shows:

- which settings changed, and whether the suggested patch was actually applied
- the step response before (dashed) and after (solid) on each axis
- scores, bounce-back, propwash, noise and motor numbers side by side
- a verdict (better, worse or no clear difference), with a warning if the two packs were flown too differently to compare fairly
- a **Copy summary** button for posting the result

Two packs on the same tune also show how much the numbers move by themselves, which is worth knowing before trusting any single log.

### Community results

<img src="docs/images/share.jpg" alt="Share to community results dialog" width="440" align="right">

Press **Share to community results** to publish your before & after as a public entry (a GitHub issue you check before posting, no log file uploaded). **Community results** in the same tab lists what everyone has shared: the quad, what changed, the scores before and after, and the verdict. Browse them on GitHub too: [shared results](https://github.com/SonnysRage/pitbox-tune-lab/issues?q=label%3Aresult).

<br clear="right">

<img src="docs/images/before-after.jpg" alt="Before and after comparison of two flights" width="760">

## Feedback

Spotted the advice getting something wrong? Hit **Send feedback** in the app. It opens a GitHub issue pre-filled with the flight's stats (build info, detected values, step response numbers and the advice it gave), and you can drag in the zipped log too. It's for making the detection and advice better, not for personal tuning help.

<img src="docs/images/feedback.jpg" alt="Feedback form with the stats that get sent" width="440">

## 3D flight replay

| Flight replay | Propwash detected |
|---|---|
| <img src="docs/images/replay.gif" alt="Holographic 3D replay of a flight" width="420"> | <img src="docs/images/propwash.gif" alt="Propwash rings rising through the props on the hologram" width="420"> |

A holographic model of your quad replays the flight. Its attitude is rebuilt from the gyro, the props spin at each motor's real output, and the thrust beams change colour with load. Around it are an artificial horizon, motor gauges laid out in the quad's X shape, rotation-rate bars against your stick input, and a live oscilloscope. **Jump to worst moment** takes you straight to where the quad tracked worst, played at quarter speed. When propwash is detected after a throttle chop, dirty-air rings rise back up through the props, the frame shakes and a **PROPWASH** warning flashes. The **Propwash** button cycles through the worst events.

## Deep-dive views

| Step response | Noise & filters |
|---|---|
| ![Step response per axis with confidence band](docs/images/step.jpg) | ![Throttle vs frequency heatmaps and spectrum](docs/images/noise.jpg) |
| Averaged response per axis with a 95% confidence band, plus overshoot, bounce-back, rise time and settling. Pin a flight to compare before/after a tune change. | Throttle-vs-frequency heatmaps for unfiltered gyro, filtered gyro and D-term, your dynamic notch range overlaid, the spectrum, and measured filter delay. |

**Flight trace:** a zoomable gyro-vs-setpoint trace with throttle and motors. Drag across any section and analyse just that part of the flight.

![Flight trace](docs/images/trace.jpg)

## Read logs straight off the quad (USB)

No need for Betaflight Configurator to get your logs off. Tap **Read quad**, plug the quad in by USB (props off, no battery needed) and pick it from the list. Tune Lab downloads the logs from the onboard flash over MSP, saves a copy of the `.BBL` file and analyses it straight away. It can also erase the flash afterwards, or restart an SD-card board as a USB drive.

<img src="docs/images/usb.jpg" alt="Downloading logs from a flight controller over USB" width="480">

**Send to quad** works the other way. Press it next to the CLI patch and Tune Lab saves a `diff all` backup, shows each setting as it is now and what it will become, and skips anything already set. When you press **Write & save** it sends each line, reads the values back to check them, and only then saves, and tells you if the flight controller didn't confirm it. If anything fails, or you cancel, the quad restarts without saving so nothing changes. It also warns you if the quad's name or firmware doesn't match the log, or if its PIDs have changed since the log was flown (so you don't apply a patch made for an older tune). **Undo last send** puts back the values from before the last write.

- **Android:** Chrome or the installed web app, with a USB OTG adapter. The Android APK works too (it asks for USB permission the first time).
- **Windows / Mac / Linux:** Chrome or Edge. Windows needs the flight controller's VCP driver, the same one Betaflight Configurator uses.
- Firefox and Safari can't talk to USB devices.

## Install it as an app

- **Android / desktop Chrome or Edge:** open the site and tap **Install app** (top bar), or use the browser menu → *Install app* / *Add to Home screen*. It gets its own icon and works offline at the field.
- **iPhone / iPad:** open the site in Safari → Share → *Add to Home Screen*.
- **Android APK:** grab `PitBox-Tune-Lab.apk` from the [Android release](https://github.com/SonnysRage/pitbox-tune-lab/releases/tag/android). Android asks you to allow installs from your browser the first time.

## How to use it

1. **Set up logging (once).** In Betaflight, set the blackbox rate to **2 kHz** and log the **unfiltered gyro**.
   - Betaflight 2025.12+: tick *Gyro (unfiltered)* on the Blackbox tab, or type `set blackbox_disable_gyrounfilt = OFF` in the CLI.
   - Betaflight 4.3–4.5: `set debug_mode = GYRO_SCALED`.
2. **Fly a 60–90 s pack** with snap rolls, flips, punch-outs and a few throttle chops.
3. **Get the log off the quad:** tap **Read quad** in Tune Lab and plug it in by USB, or download it from Betaflight's Blackbox tab (*Save flash to file* or *Mass Storage mode*).
4. **[Open Tune Lab](https://sonnysrage.github.io/pitbox-tune-lab/)** and drop the `.bbl` file in. Multi-flight files get a flight picker.
5. **Read the headline, check the findings, paste the CLI patch.** Fly one pack, then compare.

No log handy? Click **Try a sample flight** on the start screen.

<img src="docs/images/phone.jpg" alt="Tune Lab on a phone" width="260" align="right">

## Supported firmware

- **Betaflight 4.2 → 2026.6** — full support, including simplified-tuning sliders and the 2025.12 D / D-max naming
- **Betaflight 2026.12** — setting names, slider maths and log format checked against the firmware source, not yet tested on a real log
- **Betaflight 3.x** — decoded and analysed; setpoint is rebuilt from your rates
- **EmuFlight / Rotorflight / INAV** — logs decode, but the tuning advice is written for Betaflight
- Works on Windows, macOS, Linux, Android and iOS in any modern browser. The 3D replay needs WebGL.

## Privacy

Logs are decoded and analysed entirely inside your browser tab. Nothing is uploaded, there are no accounts, and there are no trackers. The only time anything leaves your device is if you choose **Send feedback**, which opens a public GitHub issue you can review before posting.

## ⚠️ Safety and disclaimer

The tuning advice comes from established tuning practice and has been tested against 41 real flights from public logs, plus test logs from pilots on quads from 2.5" to 18", (Betaflight 3.1 to 2025.12, plus EmuFlight). **It is a guide, not a guarantee.** Wrong PID or filter settings can overheat motors and ESCs, cause flyaways or crashes, and damage property or hurt people.

- Back up your settings first (`diff all` in the CLI) so you can always go back.
- **Change one thing per pack** and feel your motors after every flight.
- **Take the props off** for any bench testing with a battery connected.
- Fly in a safe place, within the law where you live.

**Built-in safety limits:**
- If the quad is vibrating badly (damaged prop, bent shaft, loose hardware), Tune Lab says **fix the hardware first** and holds back every gain increase.
- No single increase bigger than **10% per pack**.
- Increases stop at **30% above the first tune Tune Lab saw** for that quad. Going past that usually means a hardware problem, not a tuning one.
- Logs below 1 kHz, or without unfiltered gyro, can't show motor noise. From those logs Tune Lab **never suggests more D or less filtering**, only reductions.
- Changes that could stop the quad arming (like bidirectional DShot) carry a warning and the undo command.
- If your PID sliders don't match your PIDs (changed but never applied), Tune Lab **never runs `simplified_tuning apply`**, which would jump every PID at once. It sets the changed PIDs directly and warns you.
- Noise is judged in dB over 100–500 Hz. A quad that's genuinely noisy never gets more D or less filtering.

PitBox Tune Lab is provided **"as is", without warranty of any kind** (see the licence). You are responsible for the changes you make to your aircraft. The 3D attitude is rebuilt from the gyro with gentle self-levelling, so flips and rolls replay faithfully but slow drift is approximate.

## Under the hood

A single static page with no build server needed:

- `src/decoder.js` — a JavaScript blackbox decoder based on the Betaflight blackbox format and [Betaflight Blackbox Explorer](https://github.com/betaflight/blackbox-log-viewer)'s decoder (all field encodings and predictors, multi-log files, corrupt-frame recovery)
- `src/analysis.js` — Welch spectra, throttle heatmaps, Wiener-deconvolution step response, filter-delay cross-correlation, propwash and motor metrics
- `src/advisor.js` — the rules engine and CLI generator
- `src/holo.js` — the Three.js hologram and attitude reconstruction
- `index.html` — everything above inlined into one file and hosted on GitHub Pages

## Contributing

Bug reports and logs that produce odd advice are really welcome. Please [open an issue](../../issues) and attach the `.bbl` if you can.

## Credits & licence

PitBox Tune Lab © 2026 SonnysRage, released under the **[GNU GPL v3.0](LICENSE)**, the same licence as Betaflight and its tools. You're free to use, study, share and modify it. If you distribute a modified version, it must stay open source under GPL-3.0.

- Blackbox decoding is based on [Betaflight Blackbox Explorer](https://github.com/betaflight/blackbox-log-viewer) (GPL-3.0).
- Uses [three.js](https://threejs.org) (MIT) and the Orbitron, Chakra Petch and JetBrains Mono fonts (SIL OFL).
- The bundled sample flight is test data from [ilya-epifanov/fc-blackbox](https://github.com/ilya-epifanov/fc-blackbox) (MIT).

Thanks to Volker.

Full details are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Betaflight and PIDtoolbox are named only to describe compatibility. This project is not affiliated with or endorsed by either.
