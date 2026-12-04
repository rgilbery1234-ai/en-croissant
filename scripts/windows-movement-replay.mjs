import { writeFileSync } from "node:fs";

export function writeMovementReplay(path, apps, clips) {
  const data = JSON.stringify({
    apps: apps.map(({ version, label }) => ({ version, label })),
    clips,
  }).replaceAll("<", "\\u003c");
  writeFileSync(
    path,
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chessora Windows movement comparison</title>
<style>
  :root { color-scheme: dark; font: 16px system-ui, sans-serif; }
  body { margin: 24px; background: #101318; color: #edf0f3; }
  h1 { font-size: 1.4rem; margin: 0 0 8px; }
  p { margin: 0 0 18px; color: #adb8c4; }
  nav { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 16px; }
  select, button { font: inherit; padding: 6px; }
  input[type=range] { min-width: 120px; flex: 1; }
  #boards { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,330px),1fr)); gap: 12px; }
  figure { margin: 0; }
  figcaption { margin-bottom: 6px; }
  img { width: 100%; display: block; border: 1px solid #303945; }
</style>
<h1>Chessora Windows movement comparison</h1>
<p>Captured from the installed Windows apps. Each column uses the same input sequence.</p>
<nav>
  <label>Sequence <select id="sequence"></select></label>
  <button id="play" type="button">Play</button>
  <label>Speed <select id="speed"><option value="1">1×</option><option value="0.25">¼×</option></select></label>
  <input type="range" id="seek" min="0" value="0" aria-label="Replay position in milliseconds">
  <output id="time" for="seek"></output>
</nav>
<section id="boards"></section>
<script>
const {apps,clips} = ${data};
const sequence = document.getElementById('sequence');
const play = document.getElementById('play');
const seek = document.getElementById('seek');
const speed = document.getElementById('speed');
const time = document.getElementById('time');
const container = document.getElementById('boards');
const scenes = new Set(Object.values(clips).flatMap(versions => Object.keys(versions)));
for (const name of scenes) sequence.add(new Option(name, name));
let lanes = [], length = 0, elapsed = 0, last = 0, playing = false;
function paint() {
  for (const lane of lanes) {
    let index = lane.frames.findLastIndex(frame => frame.t <= elapsed);
    index = Math.max(0, index);
    if (index !== lane.index) {
      lane.image.src = 'data:image/jpeg;base64,' + lane.frames[index].jpeg;
      lane.index = index;
    }
  }
  seek.value = elapsed;
  time.value = (elapsed / 1000).toFixed(2) + ' s';
}
function select() {
  playing = false;
  play.textContent = 'Play';
  elapsed = 0;
  container.replaceChildren();
  lanes = [];
  for (const app of apps) {
    const frames = clips[app.version]?.[sequence.value];
    if (!frames?.length) continue;
    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = app.label;
    const image = document.createElement('img');
    image.alt = app.label + ' board during ' + sequence.value.toLowerCase();
    figure.append(caption, image);
    container.append(figure);
    lanes.push({frames, image, index:-1});
  }
  length = Math.max(1, ...lanes.map(lane => lane.frames.at(-1).t));
  seek.max = length;
  paint();
}
function frame(now) {
  if (!playing) return;
  elapsed = Math.min(length, elapsed + (now - last) * Number(speed.value));
  last = now;
  paint();
  if (elapsed < length) requestAnimationFrame(frame);
  else {
    playing = false;
    play.textContent = 'Play';
  }
}
play.addEventListener('click', () => {
  playing = !playing;
  play.textContent = playing ? 'Pause' : 'Play';
  if (!playing) return;
  if (elapsed >= length) elapsed = 0;
  last = performance.now();
  requestAnimationFrame(frame);
});
seek.addEventListener('input', () => { elapsed = Number(seek.value); paint(); });
sequence.addEventListener('change', select);
select();
</script>
</html>`,
  );
}
