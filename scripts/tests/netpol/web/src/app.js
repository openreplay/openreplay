// Test page for the OR-4089 e2e run: tracker + assist, one uncaught
// error for the sourcemap check, and a moving canvas for E5.
import Tracker from '@openreplay/tracker';
import trackerAssist from '@openreplay/tracker-assist';

const cfg = window.__OR;
const tracker = new Tracker({
  projectKey: cfg.projectKey,
  ingestPoint: cfg.ingest,
  __DISABLE_SECURE_MODE: true,
});
tracker.use(trackerAssist({}));
tracker.start({ userID: 'np-e2e-' + cfg.runId }).then((r) => {
  window.__orStart = r;
  window.__sid = tracker.getSessionID();
});

function npE2eThrow() {
  throw new Error('np-e2e-sourcemap-' + cfg.runId);
}
window.boom = () => setTimeout(npE2eThrow, 0);

const c = document.getElementById('c');
const g = c.getContext('2d');
let t = 0;
(function draw() {
  g.fillStyle = `hsl(${t % 360},70%,50%)`;
  g.fillRect(0, 0, c.width, c.height);
  t += 3;
  requestAnimationFrame(draw);
})();
