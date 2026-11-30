import {
  MAX_NOTES, analyzePitch, analyzeMelody, smoothOctaves, estimateTempo, framesToEvents, fitRange, quantize,
  buildSongModule, parseSongModule, parseNotes, slugify, nameToMidi, freqToMidi,
} from "./core.js";

const ANALYSIS_RATE = 11025; // suficiente para melodia até ~5 kHz e deixa o YIN rápido
const MAX_DEFAULT_SECONDS = 60;
const FOLD_LOW = nameToMidi("C4");
const FOLD_HIGH = nameToMidi("B6");

const $ = (id) => document.getElementById(id);
const el = {
  drop: $("drop"), file: $("file"), dropTitle: $("dropTitle"), dropHint: $("dropHint"),
  work: $("work"), video: $("video"), pasteOnly: $("pasteOnly"),
  trimStart: $("trimStart"), trimEnd: $("trimEnd"), useVideoTime: $("useVideoTime"),
  bpm: $("bpm"), bpmAuto: $("bpmAuto"), grid: $("grid"), beats: $("beats"), pickup: $("pickup"),
  gate: $("gate"), gateOut: $("gateOut"), minNote: $("minNote"), minNoteOut: $("minNoteOut"),
  filter: $("filter"), repeats: $("repeats"),
  mode: $("mode"), voicing: $("voicing"), voicingOut: $("voicingOut"), voicingRow: $("voicingRow"),
  transpose: $("transpose"), transposeOut: $("transposeOut"), fold: $("fold"),
  title: $("title"), artist: $("artist"), emoji: $("emoji"), songId: $("songId"), idLabel: $("idLabel"),
  status: $("status"), roll: $("roll"), count: $("count"), duration: $("duration"), range: $("range"),
  play: $("play"), playBoth: $("playBoth"), copy: $("copy"), download: $("download"),
  output: $("output"), parseErrors: $("parseErrors"),
};

const state = {
  audio: null,        // AudioBuffer decodificado
  analysis: null,     // { frames, frameDuration, key }
  idTouched: false,
  playing: null,      // { ctx, start, notes, raf }
  runId: 0,
  originAt: null,     // segundo do arquivo onde a 1ª nota gerada começa
};

let audioCtx = null;
const getCtx = () => (audioCtx ??= new AudioContext());

// ---------- status ----------

function setStatus(text, kind = "") {
  el.status.textContent = text;
  el.status.className = "status" + (kind ? " " + kind : "");
}

// ---------- carregar arquivo ----------

el.file.addEventListener("change", () => el.file.files[0] && loadFile(el.file.files[0]));
el.drop.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); el.file.click(); }
});
for (const ev of ["dragenter", "dragover"]) {
  el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.add("over"); });
}
for (const ev of ["dragleave", "drop"]) {
  el.drop.addEventListener(ev, () => el.drop.classList.remove("over"));
}
el.drop.addEventListener("drop", (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (f) loadFile(f);
});

el.pasteOnly.addEventListener("click", () => {
  el.work.hidden = false;
  el.pasteOnly.hidden = true;
  if (!el.output.value.trim()) {
    el.output.value = "module.exports = {\n  title: \"Nome da música\",\n  bpm: 120,\n  notes: `\n    E5:8 E5:8 R:8 E5:8 R:8 C5:8 E5:4\n  `,\n};\n";
  }
  setStatus("Cola o conteúdo do teu songs/<id>.js na caixa de código e toca.");
  refreshFromText();
  el.output.focus();
  el.output.select();
});

async function loadFile(file) {
  stopPreview();
  el.work.hidden = false;
  el.pasteOnly.hidden = true;
  el.drop.classList.add("loaded");
  el.dropTitle.textContent = file.name;
  el.dropHint.textContent = "Trocar arquivo";
  setStatus("Lendo o áudio…");

  if (el.video.src) URL.revokeObjectURL(el.video.src);
  el.video.src = URL.createObjectURL(file);

  const baseName = file.name.replace(/\.[^.]+$/, "");
  el.title.value = baseName.replace(/[_-]+/g, " ").trim();
  if (!state.idTouched) el.songId.value = slugify(el.title.value);
  el.idLabel.textContent = el.songId.value;

  try {
    const buf = await file.arrayBuffer();
    state.audio = await getCtx().decodeAudioData(buf);
  } catch {
    state.audio = null;
    setStatus("Não deu para ler o áudio desse arquivo. Confere se o vídeo tem som, ou converte para MP3/WAV e tenta de novo.", "error");
    return;
  }

  const dur = state.audio.duration;
  el.trimStart.value = "0";
  el.trimEnd.value = Math.min(dur, MAX_DEFAULT_SECONDS).toFixed(1);
  el.trimStart.max = el.trimEnd.max = dur.toFixed(1);
  state.analysis = null;
  await convert();
  if (dur > MAX_DEFAULT_SECONDS) {
    setStatus(`O arquivo tem ${fmtTime(dur)}; peguei só o primeiro minuto. Ajusta o trecho se quiser outra parte.`, "warn");
  }
}

// ---------- pipeline ----------

function analysisKey() {
  return [el.trimStart.value, el.trimEnd.value, el.filter.checked, el.gate.value,
    el.mode.value, el.mode.value === "band" ? el.voicing.value : ""].join("|");
}

/** Renderiza o trecho reamostrado e filtrado. Devolve { mono, left, right }. */
async function renderAudio(audio, start, end, filter) {
  const dur = Math.max(0.1, end - start);
  const channels = Math.min(2, audio.numberOfChannels);
  const ctx = new OfflineAudioContext(channels, Math.ceil(dur * ANALYSIS_RATE), ANALYSIS_RATE);
  const src = ctx.createBufferSource();
  src.buffer = audio;
  let node = src;
  if (filter) {
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass"; hp.frequency.value = 150;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.frequency.value = 2500;
    node.connect(hp); hp.connect(lp); node = lp;
  }
  node.connect(ctx.destination);
  src.start(0, start, dur);
  const out = await ctx.startRendering();
  if (channels === 1) return { mono: out.getChannelData(0), left: null, right: null };
  const left = out.getChannelData(0), right = out.getChannelData(1);
  const mono = new Float32Array(left.length);
  for (let i = 0; i < mono.length; i++) mono[i] = (left[i] + right[i]) / 2;
  return { mono, left, right };
}

async function convert() {
  if (!state.audio) return;
  const run = ++state.runId;
  stopPreview();

  const dur = state.audio.duration;
  let start = clamp(parseFloat(el.trimStart.value) || 0, 0, dur);
  let end = clamp(parseFloat(el.trimEnd.value) || dur, 0, dur);
  if (end <= start + 0.2) {
    setStatus("O fim do trecho precisa vir depois do início.", "error");
    return;
  }

  const key = analysisKey();
  if (!state.analysis || state.analysis.key !== key) {
    setStatus("Procurando a melodia… 0%");
    const rendered = await renderAudio(state.audio, start, end, el.filter.checked);
    if (run !== state.runId) return;
    const mode = el.mode.value;
    const analyze = mode === "solo" ? analyzePitch : analyzeMelody;
    const opts = {
      gateDb: parseFloat(el.gate.value),
      voicing: parseFloat(el.voicing.value),
      // voz: centro do estéreo + faixa da voz; instrumento: espectro inteiro
      vocal: mode === "band",
      left: mode === "band" ? rendered.left : null,
      right: mode === "band" ? rendered.right : null,
    };
    const res = await analyze(rendered.mono, ANALYSIS_RATE, opts, (p) => {
      if (run === state.runId) setStatus(`Procurando a melodia… ${Math.round(p * 100)}%`);
    });
    if (run !== state.runId) return;
    state.analysis = { ...res, key };
  }

  const { frames, frameDuration } = state.analysis;
  let events = framesToEvents(frames, frameDuration, {
    minNoteSec: parseFloat(el.minNote.value) / 1000,
    splitRepeats: el.repeats.checked,
    // no modo banda o limiar é maior: vibrato e vazamento da bateria
    // não podem quebrar uma nota sustentada
    attackRatio: el.mode.value === "solo" ? 2 : 3,
  });
  if (el.mode.value !== "solo") events = smoothOctaves(events);
  events = fitRange(events, {
    transpose: parseInt(el.transpose.value, 10),
    low: el.fold.checked ? FOLD_LOW : null,
    high: el.fold.checked ? FOLD_HIGH : null,
  });

  if (el.bpmAuto.checked) {
    const { frames: f, frameDuration: fd } = state.analysis;
    el.bpm.value = estimateTempo(f, fd, events);
  }
  const bpm = clamp(parseFloat(el.bpm.value) || 120, 30, 300);
  let tokens = quantize(events, bpm, { grid: parseInt(el.grid.value, 10) });

  let msg = "";
  let kind = "";
  if (!tokens.length) {
    msg = "Não achei melodia nesse trecho. Tenta aumentar a sensibilidade ou escolher outro trecho.";
    kind = "error";
  } else if (tokens.length > MAX_NOTES) {
    const total = tokens.length;
    tokens = tokens.slice(0, MAX_NOTES);
    while (tokens.length && tokens[tokens.length - 1].note === "R") tokens.pop();
    msg = `Saíram ${total} notas; cortei nas primeiras ${MAX_NOTES} (limite do firmware). Para pegar outra parte, muda o trecho.`;
    kind = "warn";
  } else {
    msg = `Pronto: ${tokens.length} notas a ${bpm} BPM.`;
  }

  state.originAt = start + (tokens.startSec ?? 0);
  el.output.value = buildSongModule({
    title: el.title.value.trim(),
    artist: el.artist.value.trim(),
    emoji: el.emoji.value.trim(),
    bpm,
    tokens,
    beats: parseInt(el.beats.value, 10),
    pickup: clamp(parseInt(el.pickup.value, 10) || 0, 0, tokens.length),
  });
  setStatus(msg, kind);
  refreshFromText();
}

// Reanalisa só quando muda algo que afeta o sinal; o resto é instantâneo.
const debounced = debounce(convert, 250);
for (const input of [el.trimStart, el.trimEnd, el.filter, el.gate, el.minNote, el.repeats, el.mode, el.voicing,
  el.transpose, el.fold, el.grid, el.beats, el.pickup]) {
  input.addEventListener("input", debounced);
}
el.bpm.addEventListener("input", () => { el.bpmAuto.checked = false; debounced(); });
el.bpmAuto.addEventListener("change", debounced);
for (const input of [el.title, el.artist, el.emoji]) input.addEventListener("input", debounced);
el.title.addEventListener("input", () => {
  if (!state.idTouched) { el.songId.value = slugify(el.title.value); el.idLabel.textContent = el.songId.value; }
});
el.songId.addEventListener("input", () => {
  state.idTouched = el.songId.value.trim() !== "";
  el.idLabel.textContent = slugify(el.songId.value);
});

el.gate.addEventListener("input", () => (el.gateOut.textContent = `${el.gate.value} dB`));
el.voicing.addEventListener("input", () => {
  const v = parseFloat(el.voicing.value);
  el.voicingOut.textContent = v < 0.25 ? "nenhuma" : v < 0.4 ? "poucas" : v < 0.5 ? "algumas" : "muitas";
});
const syncMode = () => (el.voicingRow.hidden = el.mode.value === "solo");
el.mode.addEventListener("change", syncMode);
syncMode();
el.minNote.addEventListener("input", () => (el.minNoteOut.textContent = `${el.minNote.value} ms`));
el.transpose.addEventListener("input", () => {
  const v = parseInt(el.transpose.value, 10);
  el.transposeOut.textContent = v > 0 ? `+${v}` : `${v}`;
});

el.useVideoTime.addEventListener("click", () => {
  const t = el.video.currentTime;
  const len = (parseFloat(el.trimEnd.value) || 0) - (parseFloat(el.trimStart.value) || 0);
  el.trimStart.value = t.toFixed(1);
  el.trimEnd.value = Math.min(state.audio?.duration ?? t + 30, t + Math.max(len, 10)).toFixed(1);
  convert();
});

// ---------- texto -> roll / contagem ----------

function currentSong() {
  const src = el.output.value;
  const { bpm, notes } = parseSongModule(src);
  if (!bpm || notes === null) return { bpm: null, notes: [], errors: [], invalid: true };
  return { bpm, ...parseNotes(notes, bpm) };
}

function refreshFromText() {
  const song = currentSong();
  const n = song.notes.length;
  const hasNotes = n > 0;
  el.play.disabled = el.copy.disabled = el.download.disabled = !hasNotes;
  el.playBoth.disabled = !hasNotes || !state.audio || state.originAt === null;

  el.count.textContent = `${n} ${n === 1 ? "nota" : "notas"} de ${MAX_NOTES}`;
  el.count.classList.toggle("over", n > MAX_NOTES);
  const total = song.notes.reduce((a, x) => a + x.seconds, 0);
  el.duration.textContent = hasNotes ? `${fmtTime(total)} tocando` : "";
  const midis = song.notes.filter((x) => x.freq).map((x) => Math.round(freqToMidi(x.freq)));
  el.range.textContent = midis.length ? `de ${midiName(Math.min(...midis))} a ${midiName(Math.max(...midis))}` : "";

  if (song.invalid) {
    el.parseErrors.hidden = false;
    el.parseErrors.textContent = "Não achei bpm ou notes no código. Mantém o formato module.exports = { bpm, notes: `…` }.";
  } else if (song.errors.length) {
    el.parseErrors.hidden = false;
    el.parseErrors.textContent = `Notas que o ESP não vai entender: ${song.errors.slice(0, 8).join(", ")}${song.errors.length > 8 ? "…" : ""}`;
  } else {
    el.parseErrors.hidden = true;
  }
  drawRoll(song.notes, -1);
}

el.output.addEventListener("input", () => { stopPreview(); refreshFromText(); });

// ---------- piano roll ----------

function drawRoll(notes, playheadSec) {
  const canvas = el.roll;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  const css = getComputedStyle(document.documentElement);
  const line = css.getPropertyValue("--mask-line").trim();
  const pad = css.getPropertyValue("--pad").trim();
  const led = css.getPropertyValue("--led").trim();
  const silk = css.getPropertyValue("--silk-dim").trim();

  const pitched = notes.filter((n) => n.freq);
  if (!pitched.length) {
    g.fillStyle = silk;
    g.font = "15px 'Atkinson Hyperlegible', sans-serif";
    g.fillText("As notas aparecem aqui.", 12, h / 2);
    return;
  }

  const midis = pitched.map((n) => freqToMidi(n.freq));
  const lo = Math.floor(Math.min(...midis)) - 2;
  const hi = Math.ceil(Math.max(...midis)) + 2;
  const total = notes.reduce((a, n) => a + n.seconds, 0);
  const left = 34, right = 8, top = 6, bottom = 6;
  const plotW = w - left - right, plotH = h - top - bottom;
  const x = (t) => left + (t / total) * plotW;
  const rowH = plotH / (hi - lo + 1);
  const y = (m) => top + (hi - m) * rowH;

  // trilhas horizontais nos Cs e rótulos
  g.font = "11px 'Chakra Petch', sans-serif";
  g.textBaseline = "middle";
  for (let m = lo; m <= hi; m++) {
    if (m % 12 !== 0) continue;
    g.strokeStyle = line;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(left, y(m) + rowH / 2);
    g.lineTo(w - right, y(m) + rowH / 2);
    g.stroke();
    g.fillStyle = silk;
    g.fillText(midiName(m), 4, y(m) + rowH / 2);
  }

  // conexões entre notas (como trilhas de cobre)
  let t = 0, prev = null;
  g.strokeStyle = line;
  g.lineWidth = 1.5;
  for (const n of notes) {
    if (n.freq) {
      const m = freqToMidi(n.freq);
      const cx = x(t), cy = y(m) + rowH / 2;
      if (prev) {
        g.beginPath();
        g.moveTo(prev.x, prev.y);
        g.lineTo(cx, prev.y);
        g.lineTo(cx, cy);
        g.stroke();
      }
      prev = { x: x(t + n.seconds), y: cy };
    }
    t += n.seconds;
  }

  // pads
  t = 0;
  const pH = Math.max(3, Math.min(rowH * 0.8, 12));
  for (const n of notes) {
    if (n.freq) {
      const m = freqToMidi(n.freq);
      const x0 = x(t), x1 = x(t + n.seconds);
      const active = playheadSec >= t && playheadSec < t + n.seconds;
      g.fillStyle = active ? led : pad;
      const pw = Math.max(2, x1 - x0 - 1);
      roundRect(g, x0 + 0.5, y(m) + (rowH - pH) / 2, pw, pH, Math.min(3, pH / 2, pw / 2));
      g.fill();
    }
    t += n.seconds;
  }

  if (playheadSec >= 0) {
    const px = x(Math.min(playheadSec, total));
    g.strokeStyle = led;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(px, top);
    g.lineTo(px, h - bottom);
    g.stroke();
    g.fillStyle = led;
    g.shadowColor = led;
    g.shadowBlur = 10;
    g.beginPath();
    g.arc(px, top + 4, 4, 0, Math.PI * 2);
    g.fill();
    g.shadowBlur = 0;
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

window.addEventListener("resize", () => {
  if (!state.playing) refreshFromText();
});

// ---------- preview com onda quadrada ----------

el.play.addEventListener("click", () => (state.playing ? stopPreview() : playPreview(false)));
el.playBoth.addEventListener("click", () => (state.playing ? stopPreview() : playPreview(true)));

function playPreview(withOriginal) {
  const song = currentSong();
  if (!song.notes.length) return;
  const ctx = getCtx();
  ctx.resume();
  const master = ctx.createGain();
  master.gain.value = 0.08; // onda quadrada é alta
  master.connect(ctx.destination);

  const t0 = ctx.currentTime + 0.08;
  let t = t0;
  const oscs = [];
  for (const n of song.notes) {
    if (n.freq) {
      // como no tone() típico do ESP: soa ~90% da duração e separa as notas
      const osc = ctx.createOscillator();
      osc.type = "square";
      osc.frequency.value = n.freq;
      osc.connect(master);
      osc.start(t);
      osc.stop(t + n.seconds * 0.9);
      oscs.push(osc);
    }
    t += n.seconds;
  }
  const total = t - t0;
  if (withOriginal && state.audio && state.originAt !== null) {
    // original um pouco mais baixo, começando exatamente na 1ª nota gerada
    const src = ctx.createBufferSource();
    src.buffer = state.audio;
    const g = ctx.createGain();
    g.gain.value = 0.6;
    src.connect(g);
    g.connect(ctx.destination);
    src.start(t0, Math.max(0, state.originAt), total);
    oscs.push(src);
    oscs.push({ stop() { g.disconnect(); } });
  }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const p = { ctx, master, oscs, raf: 0 };
  state.playing = p;
  el.play.textContent = el.playBoth.textContent = "Parar";

  const tick = () => {
    if (state.playing !== p) return;
    const now = ctx.currentTime - t0;
    if (now >= total) { stopPreview(); return; }
    if (!reduce) drawRoll(song.notes, Math.max(0, now));
    p.raf = requestAnimationFrame(tick);
  };
  tick();
}

function stopPreview() {
  const p = state.playing;
  if (!p) return;
  state.playing = null;
  cancelAnimationFrame(p.raf);
  for (const o of p.oscs) { try { o.stop(); } catch {} }
  p.master.disconnect();
  el.play.textContent = "Tocar como buzzer";
  el.playBoth.textContent = "Tocar junto com o original";
  refreshFromText();
}

// ---------- copiar / baixar ----------

el.copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(el.output.value);
  } catch {
    el.output.select();
    document.execCommand("copy");
  }
  flash(el.copy, "Copiado");
});

el.download.addEventListener("click", () => {
  const id = slugify(el.songId.value || el.title.value);
  const blob = new Blob([el.output.value], { type: "text/javascript" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${id}.js`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  flash(el.download, "Baixado");
});

function flash(btn, text) {
  const old = btn.dataset.label ?? btn.textContent;
  btn.dataset.label = old;
  btn.textContent = text;
  clearTimeout(btn._t);
  btn._t = setTimeout(() => (btn.textContent = old), 1400);
}

// ---------- utilidades ----------

function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
function fmtTime(s) {
  const m = Math.floor(s / 60);
  const sec = Math.round(s % 60);
  return m ? `${m}min${String(sec).padStart(2, "0")}s` : `${sec}s`;
}
function midiName(m) {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const r = Math.round(m);
  return `${names[((r % 12) + 12) % 12]}${Math.floor(r / 12) - 1}`;
}

refreshFromText();
