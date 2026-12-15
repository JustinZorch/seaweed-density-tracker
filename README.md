# Seaweed Density Tracker

Measures seaweed density and flow in a pumped trough from a phone camera or a video. Everything runs in the browser: there is no server, no install, and video never leaves the device.

Live readings:

- **Density in the measuring area**, in kg wet weight per m³ once calibrated. Before calibration it shows a relative index.
- **Flow rate**: the seaweed's speed along the trough × the water cross-section.
- **System average**: average density over a time window × tank volume = estimated total biomass.
- Also shown: coverage %, raw optical density, seaweed speed, throughput (kg/min) and how much of the view was ignored because of glare.

## Quick start

| How | Steps |
| --- | --- |
| On a Windows PC with a video | Download the repo (Code → Download ZIP), unzip it and double-click `start.bat` (or `index.html`). Click **Open video file**. |
| On an Android phone, live | Open the GitHub Pages link for this repo in Chrome, then tap **Use camera**. The camera needs HTTPS, which GitHub Pages provides. |
| Just try it | Click **Demo video**. A synthetic trough moves at a known 4.0 cm/s, so you can check the speed reading. |

## Setting up at the trough

1. **Mount the phone** above the trough, pointing straight down at a 0.5–1 m section. Make sure it can't move. Shading that section from roof lights cuts glare a lot. A polarising clip-on lens helps too.
2. **Set the measuring area.** Click **Set measuring area**, then click its 4 corners going round it. Corners 1 → 2 run along one edge of the trough in the direction of flow, then 3 → 4 run back along the other edge. Enter its real length and width in metres under Settings. The app straightens this area, so a slightly angled camera still works.
3. **Capture the background.** With no seaweed in the measuring area, click **Capture empty trough**. If you can't empty it, leave it on automatic and the app learns the liner's brightness as seaweed drifts past. Capture gives better results.
4. **Enter the trough and tank settings:** water width and depth (these give the cross-section) and the tank/system volume.

## Calibration (turns the index into kg/m³)

1. Click **Take sample** as you scoop seaweed and water from the measuring area. The app records the optical density averaged over the last 5 seconds.
2. Drain the seaweed and weigh it. Enter the wet weight (kg) and the volume you scooped (L).
3. Repeat at different densities. 2 samples are enough to fit; 8–15 from low to high density gives a reliable curve.
4. Choose a model and click **Fit**. The R² shows how well it fits. Start with *Linear through zero*, and try *Power curve* if dense patches read low.

Settings, the measuring area and calibration are saved in the browser (localStorage) on that device. Click **Download log (CSV)** for one row per second of all readings.

## How it works

- **Optical density.** Seaweed on the white liner blocks light, and overlapping fronds block more. For each pixel, OD = log10(liner brightness / pixel brightness). The mean OD over the measuring area rises with the amount of seaweed, and keeps rising when the area is fully covered but layers stack up. Coverage % alone would stop at 100%.
- **Glare and bubbles.** Pixels that are saturated, or brighter than the clean liner, are ignored instead of being counted as water.
- **Speed.** Each frame produces a profile of OD along the trough. The app compares it with the profile from about 0.5 s earlier and finds the shift that matches best. It doesn't follow individual clumps, so clumps changing shape as they move have little effect. The median of recent estimates is reported.
- **Calibration** maps mean OD to kg/m³ using your weighed samples.

The processing lives in `js/core.js`. It has no browser dependencies and is unit-tested with Node:

```
npm test
```

## Files

- `index.html`, `css/style.css`: the page
- `js/core.js`: image processing, speed tracking, calibration (tested)
- `js/app.js`: camera/video input, UI, logging
- `js/chart.js`: history chart
- `js/demo.js`: synthetic demo trough
- `tests/`: unit tests

## Limitations and next steps

- Readings are only as stable as the lighting. Phone auto-exposure is locked where Android allows it, but shading the measuring section is the biggest improvement.
- Seaweed sitting deep below other seaweed is only seen through the layers above it, so very thick piles read low. The power-curve calibration partly corrects for this.
- Speed is measured at the surface over the measuring area. Flow rate assumes the water moves at the seaweed's speed.
- Possible later additions: a small backend for central logging, multiple cameras, alarms.
