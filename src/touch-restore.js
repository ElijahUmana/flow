'use strict';
/* macOS's own trackpad gestures that Flow takes while it is in front (touch.js), and how they go back. Required by
   touch.js, and run by its watchdog outside Flow (ELECTRON_RUN_AS_NODE=1 Flow touch-restore.js <kept file> <module>)
   after a Flow ended still holding them: the gestures go back to the built-in trackpad's stored settings at once, the
   Accessibility zoom gesture back on when Flow had turned it off, and the kept file goes once both are back (the
   watchdog runs activateSettings -u after it, so macOS applies everything it has stored). Nothing here needs Electron. */

const fs = require('fs');

// in the order they are set: four fingers first, the one a swipe right after Mission Control needs
const TAKEN = ['TrackpadFourFingerHorizSwipeGesture', 'TrackpadThreeFingerHorizSwipeGesture', 'TrackpadThreeFingerVertSwipeGesture', 'TrackpadThreeFingerTapGesture'];

/* What macOS has for the gestures Flow takes, { key: value } for those it has a value for: the built-in trackpad's
   stored settings, which Flow never writes. FLOW_TRACKPAD_MACOS ({ key: value }) stands in for them in a test copy
   beside a Flow that still holds the stored ones at 0. */
function macosValues(addon) {
  const own = process.env.FLOW_TRACKPAD_MACOS;
  const v = own ? JSON.parse(own) : addon.trackpad(TAKEN);
  return Object.fromEntries(TAKEN.filter((k) => Number.isFinite(v[k])).map((k) => [k, v[k]]));
}

function main() {
  const [file, addonPath] = process.argv.slice(2);
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  const addon = require(addonPath);
  const g = addon.gesturesNow(macosValues(addon));
  const zoomBack = !kept.zoom || addon.zoomNow(true);
  if (zoomBack) fs.rmSync(file, { force: true });
  console.log(`${new Date().toISOString()} Flow ${kept.pid} ended holding the trackpad: ${g.ok} gestures back${g.failed ? `, not ${g.failed}` : ''}; zoom gesture ${kept.zoom ? (zoomBack ? 'back on' : 'NOT back on (macOS refused the write)') : 'untouched'}`);
}

if (require.main === module) main();

module.exports = { TAKEN, macosValues };
