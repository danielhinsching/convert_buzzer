// Núcleo do conversor: funções puras, sem DOM.
// Funciona no navegador (ES module) e no Node (testes).

export const MAX_NOTES = 600;

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTE_INDEX = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

// Durações em "unidades" de fusa (32 avos de semibreve).
// Semibreve = 32, mínima = 16, semínima = 8, colcheia = 4, semicolcheia = 2, fusa = 1.
const DURATIONS = [
  { units: 48, label: "1." },
  { units: 32, label: "1" },
  { units: 24, label: "2." },
  { units: 16, label: "2" },
  { units: 12, label: "4." },
  { units: 8, label: "4" },
  { units: 6, label: "8." },
  { units: 4, label: "8" },
  { units: 3, label: "16." },
  { units: 2, label: "16" },
  { units: 1, label: "32" },
];

// ---------- notas <-> frequência ----------

export function freqToMidi(freq) {
  return 69 + 12 * Math.log2(freq / 440);
}

export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function midiToName(midi) {
  const name = NOTE_NAMES[((midi % 12) + 12) % 12];
  const octave = Math.floor(midi / 12) - 1;
  return `${name}${octave}`;
}

export function nameToMidi(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d)$/.exec(name);
  if (!m) return null;
  let semis = NOTE_INDEX[m[1].toUpperCase()];
  if (m[2] === "#") semis += 1;
  if (m[2] === "b") semis -= 1;
  return (parseInt(m[3], 10) + 1) * 12 + semis;
}

// ---------- detecção de pitch (YIN) ----------

/**
 * Estima a frequência fundamental de um frame com o algoritmo YIN.
 * Retorna { freq, confidence } ou null se não achou periodicidade.
 */
export function yin(frame, sampleRate, { minFreq = 80, maxFreq = 2000, threshold = 0.15 } = {}) {
  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  const tauMax = Math.min(Math.floor(sampleRate / minFreq), Math.floor(frame.length / 2));
  const w = frame.length - tauMax;
  if (tauMax <= tauMin || w <= 0) return null;

  const d = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    for (let j = 0; j < w; j++) {
      const diff = frame[j] - frame[j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }

  // diferença normalizada pela média cumulativa
  d[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += d[tau];
    d[tau] = running === 0 ? 1 : (d[tau] * tau) / running;
  }

  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (d[t] < threshold) {
      while (t + 1 <= tauMax && d[t + 1] < d[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau === -1) return null;

  // interpolação parabólica para precisão sub-amostra
  let better = tau;
  if (tau > 1 && tau < tauMax) {
    const a = d[tau - 1], b = d[tau], c = d[tau + 1];
    const denom = a + c - 2 * b;
    if (denom !== 0) better = tau + (a - c) / (2 * denom);
  }
  return { freq: sampleRate / better, confidence: 1 - d[tau] };
}

function rms(frame) {
  let s = 0;
  for (let i = 0; i < frame.length; i++) s += frame[i] * frame[i];
  return Math.sqrt(s / frame.length);
}

/**
 * Analisa o sinal mono inteiro e devolve um array de frames
 * { time, midi (inteiro ou null), rms }.
 * onProgress(0..1) é chamado periodicamente; é async para não travar a UI.
 */
export async function analyzePitch(samples, sampleRate, opts = {}, onProgress) {
  const frameSize = opts.frameSize ?? 1024;
  const hop = opts.hop ?? 256;
  const minConfidence = opts.minConfidence ?? 0.8;
  const gateDb = opts.gateDb ?? -35; // abaixo do pico => silêncio

  const nFrames = Math.max(0, Math.floor((samples.length - frameSize) / hop) + 1);
  const levels = new Float32Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    levels[i] = rms(samples.subarray(i * hop, i * hop + frameSize));
  }
  let peak = 0;
  for (const l of levels) if (l > peak) peak = l;
  const gate = peak * Math.pow(10, gateDb / 20);

  // energia em janela curta (= hop) para achar re-ataques de notas repetidas
  const centerOffset = Math.floor((frameSize - hop) / 2);

  const frames = new Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    const start = i * hop;
    let midi = null;
    if (levels[i] > gate && levels[i] > 1e-4) {
      const r = yin(samples.subarray(start, start + frameSize), sampleRate, opts);
      if (r && r.confidence >= minConfidence) midi = Math.round(freqToMidi(r.freq));
    }
    const onset = rms(samples.subarray(start + centerOffset, start + centerOffset + hop));
    frames[i] = { time: (start + frameSize / 2) / sampleRate, midi, rms: levels[i], onset };
    if (onProgress && i % 400 === 0) {
      onProgress(i / nFrames);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (onProgress) onProgress(1);
  return { frames, frameDuration: hop / sampleRate };
}

// ---------- tempo ----------

/** Estima o BPM pela autocorrelação do envelope de ataques. */
export function estimateBpm(frames, frameDuration, { min = 70, max = 180 } = {}) {
  if (frames.length < 8) return 120;
  const env = new Float32Array(frames.length);
  for (let i = 1; i < frames.length; i++) {
    const a = Math.log(frames[i].rms + 1e-6);
    const b = Math.log(frames[i - 1].rms + 1e-6);
    env[i] = Math.max(0, a - b);
    // troca de nota também conta como ataque
    if (frames[i].midi !== null && frames[i].midi !== frames[i - 1].midi) env[i] += 0.5;
  }
  let best = 120, bestScore = -Infinity;
  for (let bpm = min; bpm <= max; bpm++) {
    const lag = 60 / bpm / frameDuration;
    const l0 = Math.floor(lag), frac = lag - l0;
    let score = 0;
    for (let i = 0; i + l0 + 1 < env.length; i++) {
      score += env[i] * (env[i + l0] * (1 - frac) + env[i + l0 + 1] * frac);
    }
    score /= env.length - l0;
    // leve preferência por andamentos perto de 120
    score *= 1 - 0.15 * Math.abs(Math.log2(bpm / 120));
    if (score > bestScore) { bestScore = score; best = bpm; }
  }
  return best;
}

/**
 * Ajusta o BPM fino: testa andamentos perto do estimado e fica com o que
 * faz os inícios das notas caírem mais perto da grade de semicolcheias.
 */
export function refineBpm(events, bpm, { spread = 8 } = {}) {
  if (events.length < 6) return bpm;
  const anchor = events[0].start;
  let best = bpm, bestErr = Infinity;
  for (let b = Math.max(30, bpm - spread); b <= bpm + spread; b++) {
    const step = 60 / b / 4; // semicolcheia em segundos
    let err = 0;
    for (const e of events) {
      const pos = (e.start - anchor) / step;
      const d = pos - Math.round(pos); // fração da grade, -0.5..0.5
      err += d * d;
    }
    // desempate leve em favor do estimado
    err = err / events.length + 0.0005 * Math.abs(b - bpm);
    if (err < bestErr) { bestErr = err; best = b; }
  }
  return best;
}

// ---------- frames -> eventos ----------

function medianFilter(values, radius) {
  if (radius <= 0) return values.slice();
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const win = [];
    for (let j = i - radius; j <= i + radius; j++) {
      if (j >= 0 && j < values.length) win.push(values[j] ?? -1);
    }
    win.sort((a, b) => a - b);
    const m = win[Math.floor(win.length / 2)];
    out[i] = m === -1 ? null : m;
  }
  return out;
}

/**
 * Agrupa frames em eventos { start, end, midi } (segundos).
 * - smoothing: raio do filtro de mediana (em frames)
 * - minNoteSec: notas mais curtas que isso viram parte da vizinha
 * - splitRepeats: quebra notas iguais seguidas quando o volume "re-ataca"
 */
export function framesToEvents(frames, frameDuration, opts = {}) {
  const smoothing = opts.smoothing ?? 2;
  const minNoteSec = opts.minNoteSec ?? 0.06;
  const splitRepeats = opts.splitRepeats ?? true;
  const attackRatio = opts.attackRatio ?? 2;

  const midis = medianFilter(frames.map((f) => f.midi), smoothing);

  // 1) corridas de frames iguais
  let runs = [];
  let cur = null;
  let localMin = Infinity;
  for (let i = 0; i < midis.length; i++) {
    const m = midis[i];
    const level = frames[i].onset ?? frames[i].rms;
    const reattack =
      splitRepeats && cur && m !== null && m === cur.midi &&
      i - cur.startFrame >= 2 && level > localMin * attackRatio;
    if (!cur || m !== cur.midi || reattack) {
      if (cur) runs.push(cur);
      cur = { midi: m, startFrame: i, endFrame: i + 1, reattack: !!reattack };
      localMin = level;
    } else {
      cur.endFrame = i + 1;
      localMin = Math.min(localMin, level);
    }
  }
  if (cur) runs.push(cur);

  // 2) absorve pedaços curtos demais no vizinho anterior (ou seguinte)
  const minFrames = Math.max(1, Math.round(minNoteSec / frameDuration));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (r.endFrame - r.startFrame >= minFrames || runs.length === 1) continue;
      const prev = runs[i - 1], next = runs[i + 1];
      const target = prev ?? next;
      if (target === prev) prev.endFrame = r.endFrame;
      else next.startFrame = r.startFrame;
      runs.splice(i, 1);
      changed = true;
      break;
    }
  }

  // 3) junta vizinhos que ficaram com a mesma nota (sem re-ataque entre eles)
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && last.midi === r.midi && (r.midi === null || !r.reattack)) last.endFrame = r.endFrame;
    else merged.push({ ...r });
  }

  const t0 = frames.length ? frames[0].time : 0;
  return merged
    .filter((r) => r.midi !== null)
    .map((r) => ({
      start: t0 + (r.startFrame - 0.5) * frameDuration,
      end: t0 + (r.endFrame - 0.5) * frameDuration,
      midi: r.midi,
    }));
}

/** Transpõe e "dobra" oitavas para caber na faixa onde o buzzer soa bem. */
export function fitRange(events, { transpose = 0, low = null, high = null } = {}) {
  return events.map((e) => {
    let m = e.midi + transpose;
    if (low !== null) while (m < low) m += 12;
    if (high !== null) while (m > high) m -= 12;
    return { ...e, midi: m };
  });
}

// ---------- quantização ----------

/** Quebra uma duração (em unidades de fusa) em valores de nota existentes. */
export function splitUnits(units) {
  const out = [];
  let left = units;
  while (left > 0) {
    const d = DURATIONS.find((x) => x.units <= left);
    out.push(d);
    left -= d.units;
  }
  return out;
}

/**
 * Converte eventos (segundos) em tokens { note, units, label } alinhados
 * a uma grade rítmica. grid = unidades por passo (1 = fusa, 2 = semicolcheia...).
 */
export function quantize(events, bpm, { grid = 2, trimLeadingSilence = true } = {}) {
  const unitSec = 60 / bpm / 8; // semínima = 8 unidades
  // a grade começa na primeira nota, não no início do arquivo
  const anchor = trimLeadingSilence && events.length ? events[0].start : 0;
  const toUnits = (t) => Math.round((t - anchor) / unitSec / grid) * grid;

  const placed = [];
  for (const e of events) {
    const s = toUnits(e.start);
    const en = toUnits(e.end);
    if (en <= s) continue;
    const prev = placed[placed.length - 1];
    const start = prev ? Math.max(s, prev.end) : s;
    if (en <= start) continue;
    placed.push({ midi: e.midi, start, end: en });
  }

  const tokens = [];
  let cursor = placed.length && trimLeadingSilence ? placed[0].start : 0;
  for (const p of placed) {
    if (p.start > cursor) {
      for (const d of splitUnits(p.start - cursor)) tokens.push({ note: "R", units: d.units, label: d.label });
    }
    const name = midiToName(p.midi);
    for (const d of splitUnits(p.end - p.start)) tokens.push({ note: name, units: d.units, label: d.label });
    cursor = p.end;
  }
  return tokens;
}

// ---------- saída ----------

function jsString(s) {
  return JSON.stringify(String(s ?? ""));
}

/** Formata as notas com uma linha por compasso (4/4). */
export function formatNotes(tokens, { indent = "    ", unitsPerLine = 32 } = {}) {
  const lines = [];
  let line = [];
  let acc = 0;
  for (const t of tokens) {
    line.push(`${t.note}:${t.label}`);
    acc += t.units;
    if (acc >= unitsPerLine) {
      lines.push(indent + line.join(" "));
      line = [];
      acc = acc % unitsPerLine;
    }
  }
  if (line.length) lines.push(indent + line.join(" "));
  return lines.join("\n");
}

export function buildSongModule({ title, artist, emoji, bpm, tokens }) {
  const out = ["module.exports = {", `  title: ${jsString(title || "Sem título")},`];
  if (artist) out.push(`  artist: ${jsString(artist)},`);
  if (emoji) out.push(`  emoji: ${jsString(emoji)},`);
  out.push(`  bpm: ${Math.round(bpm)},`);
  out.push("  notes: `");
  out.push(formatNotes(tokens));
  out.push("  `,");
  out.push("};");
  return out.join("\n") + "\n";
}

/** Gera um id de arquivo a partir do título: "Super Mario Bros" -> "super-mario-bros". */
export function slugify(s) {
  return String(s || "musica")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "musica";
}

// ---------- leitura (para o preview) ----------

/**
 * Lê o texto de notas no formato NOTA:DURAÇÃO.
 * Retorna { notes: [{ freq|null, seconds }], errors: [token] }.
 */
export function parseNotes(text, bpm) {
  const whole = (60 / bpm) * 4;
  const notes = [];
  const errors = [];
  for (const tok of String(text).trim().split(/\s+/).filter(Boolean)) {
    const m = /^([A-Ga-g][#b]?-?\d|R|r):(-?)(\d+)(\.?)$/.exec(tok);
    if (!m) { errors.push(tok); continue; }
    const div = parseInt(m[3], 10);
    if (![1, 2, 4, 8, 16, 32].includes(div)) { errors.push(tok); continue; }
    let seconds = whole / div;
    if (m[2] === "-" || m[4] === ".") seconds *= 1.5;
    if (m[1].toUpperCase() === "R") notes.push({ freq: null, seconds });
    else {
      const midi = nameToMidi(m[1]);
      if (midi === null) { errors.push(tok); continue; }
      notes.push({ freq: midiToFreq(midi), seconds });
    }
  }
  return { notes, errors };
}

/** Extrai bpm e notes de um módulo colado (songs/<id>.js). */
export function parseSongModule(src) {
  const bpm = /bpm\s*:\s*(\d+(?:\.\d+)?)/.exec(src);
  const notes = /notes\s*:\s*`([\s\S]*?)`/.exec(src);
  return {
    bpm: bpm ? parseFloat(bpm[1]) : null,
    notes: notes ? notes[1] : null,
  };
}
