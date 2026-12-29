# Seaweed Density Tracker

Measures seaweed density and flow in a pumped trough from a phone camera or a video. Everything runs in the browser: there is no server, no install, and video never leaves the device. It also works offline once loaded, and can be installed on an Android phone like an app.

Live readings:

- **Density in the measuring area**, in kg wet weight per m³ once calibrated. Before calibration it shows a relative index.
- **Flow rate**: the seaweed's speed along the trough × a velocity factor × the water cross-section.
- **System average**: average density over a time window × tank volume = estimated total biomass.
- Also shown: coverage %, raw optical density, seaweed speed per lane, throughput (kg/min), glare %, and a measurement-quality panel with plain-language warnings.

## Quick start

| How | Steps |
| --- | --- |
| On an Android phone, live | Open the GitHub Pages link for this repo in Chrome and tap **Use camera**. Then use Chrome's menu → *Add to Home screen* to install it. |
| On a Windows PC with a video | Download the repo (Code → Download ZIP), unzip it and double-click `start.bat` (or `index.html`). Click **Open video file**. Use the Speed selector to run through long videos faster; speed readings stay correct. |
| Just try it | Click **Demo video**. A synthetic trough moves at a known 4.0 cm/s. |

## Setting up at the trough

1. **Mount the phone** above the trough, pointing straight down at a 0.5–1 m section. Make sure it can't move. Shading that section from roof lights cuts glare a lot, and so does a clip-on polarising filter.
2. **Lock the camera.** Under *Phone camera*, wait a few seconds for the picture to settle, then press **Lock exposure, focus and white balance** (supported by Chrome on most Android phones). This stops the phone changing brightness on its own.
3. **Set the measuring area.** Click **Set measuring area**, then click its 4 corners going round it. Corners 1 → 2 run along one edge of the trough in the direction of flow, then 3 → 4 run back along the other edge. Enter its real length and width in metres under Settings. The app straightens this area, so a slightly angled camera still works.
4. **Capture the background.** With no seaweed in the measuring area, click **Capture empty trough**. It is saved on the device for that measuring area. Slow light changes after that, such as clouds or the sun moving, are corrected automatically from the clear liner that shows between seaweed.
5. **Enter the trough and tank settings:** water width and depth (these give the cross-section) and the tank/system volume.
6. **Check the flow once** against a known pump flow if you can, and set the velocity factor so they match (see below).

## Calibration (turns the index into kg/m³)

1. Click **Take sample** as you scoop seaweed and water from the measuring area. The app records the optical density averaged over the last 5 seconds.
2. Drain the seaweed and weigh it. Enter the wet weight (kg) and the volume you scooped (L).
3. Repeat at different densities. 2 samples are enough to fit; 8–15 from low to high density gives a reliable curve.
4. Choose a model and click **Fit**. The chart shows your samples and the curve. Two error figures are shown: the *fit error*, and the *leave-one-out error*, which is how far off the curve is for a sample it wasn't fitted to. The leave-one-out figure is the honest accuracy to quote. Start with *Linear through zero*, and try *Power curve* if dense patches read low.

The calibration belongs to the colour channel it was made with. Use **Export settings and calibration** to back it up or move it to another phone.

## How it works

- **Optical density (OD).** Seaweed on the white liner blocks light, and overlapping fronds block more. For each pixel, OD = log10(liner brightness ÷ pixel brightness), as in the Beer–Lambert law. The mean OD over the measuring area keeps rising as layers stack up, even after coverage reaches 100%.
- **Colour channel.** Red seaweeds contain phycoerythrin, which absorbs green-yellow light most strongly (peaks at about 495–566 nm). So the **green** channel gives the biggest signal, and it is the default. The quality panel shows the signal in each channel. If your seaweed changes colour and another channel becomes stronger, the app suggests switching (then recalibrate).
- **Glare and bubbles.** Pixels that are saturated, or brighter than the clean liner, are ignored instead of being counted as water. The mask is grown by 1 pixel so the edges of glints are dropped too.
- **Lighting drift.** After the background is captured, the app watches how bright the clear liner looks compared with the capture, and scales the background to match (smoothed over about 10 s). It pauses when almost no clear liner is visible.
- **Speed.** The measuring area is split into lanes across the trough (4 by default). For each lane, a profile of OD along the flow is compared with the profile from a moment earlier, and the best-matching shift gives the speed. This is the space-time idea used by river image velocimetry (STIV/LSPIV). Following the WMO image-velocimetry guide and standard PIV practice:
  - the time gap adapts so seaweed moves about 15 pixels between compared frames (15–25 px is recommended)
  - matches are rejected if the correlation is weak, the match is ambiguous, or the speed is above a believable maximum
  - each lane is checked against the others with the normalised median test (Westerweel & Scarano 2005), so a lane fooled by a reflection is outvoted
  - the reported speed is the median over a 20 s window (WMO recommends averaging at least 20–30 s)
  
  It doesn't follow individual clumps, so clumps changing shape as they move have little effect.
- **Velocity factor.** The flow rate uses seaweed speed × factor × cross-section. Use 1 if the seaweed moves with the water. In open channels the mean water speed is usually 0.8–0.9 × the surface speed (the WMO guide's default is 0.857). The best value comes from one comparison with a known pump flow.
- **Frame timing.** Video frames are timed with `requestVideoFrameCallback`, so speed stays right even when the browser skips frames or the video plays at 2× or 4×.
- **Reliability.** The screen is kept awake while measuring (Wake Lock API). The log is saved on the device every 10 s, kept for 7 days, and restored after a reload. A service worker lets the page open without a network.

The processing lives in `js/core.js`. It has no browser dependencies and is unit-tested with Node (23 tests):

```
npm test
```

## Files

- `index.html`, `css/style.css`: the page
- `js/core.js`: image processing, lighting correction, speed tracking, calibration (tested)
- `js/app.js`: camera/video input, camera controls, UI, logging
- `js/store.js`: on-device storage (log, captured backgrounds)
- `js/chart.js`: history and calibration charts
- `js/demo.js`: synthetic demo trough
- `sw.js`, `manifest.webmanifest`, `icon.svg`: offline use and install
- `tests/`: unit tests

## Limitations

- Readings depend on steady light. Lock the camera and shade the measuring section where possible.
- Seaweed deep under other seaweed is only seen through the layers above it, so very thick piles read low. The power-curve calibration partly corrects for this.
- Speed is measured at the surface over the measuring area.
- Exposure locking depends on the phone and browser. Chrome on Android supports it on most phones; iPhones do not.

## References

- WMO, *Image velocimetry guide* (camera setup, 15–25 px displacement, 20–30 s averaging, surface velocity coefficient 0.857).
- Westerweel & Scarano (2005), *Universal outlier detection for PIV data*, Experiments in Fluids.
- Gao et al. (2025), *Validity identification and rectification of FFT-STIV results*, Sensors.
- *Biomass estimations of cultivated kelp using underwater RGB images and computer vision* (2024), Frontiers in Marine Science: image area vs wet weight via a power law, r² 0.89–0.98.
- W3C Media Capture Image (exposure, focus and white-balance controls) and the Screen Wake Lock API.
