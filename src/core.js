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

// ---------- melodia em música mixada (banda inteira) ----------

/** FFT radix-2 in-place. re/im têm o mesmo tamanho (potência de 2). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** Energia nos 3 primeiros harmônicos de f0, janela curta (~46 ms) centrada em `center` (Goertzel). */
function toneEnergy(samples, center, f0, sampleRate, size = 512) {
  const start = Math.max(0, Math.floor(center - size / 2));
  const end = Math.min(samples.length, start + size);
  let total = 0;
  for (let h = 1; h <= 3; h++) {
    const w = (2 * Math.PI * f0 * h) / sampleRate;
    const coeff = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = start; i < end; i++) {
      const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i - start)) / (size - 1));
      const s0 = samples[i] * hann + coeff * s1 - s2;
      s2 = s1; s1 = s0;
    }
    total += Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / h;
  }
  return total;
}

/**
 * Extrai a melodia principal de uma música com vários instrumentos.
 *
 * 1. Espectro de cada frame (janela longa para separar notas graves).
 * 2. Para cada nota candidata, soma a energia dos seus harmônicos
 *    ("saliência"): a voz/solo costuma ser a fonte harmônica mais forte.
 * 3. Viterbi escolhe o caminho mais contínuo ao longo do tempo, com custo
 *    para pular de nota e um estado de pausa para trechos sem melodia.
 *
 * Devolve frames no mesmo formato de analyzePitch.
 */
export async function analyzeMelody(samples, sampleRate, opts = {}, onProgress) {
  const frameSize = opts.frameSize ?? 2048;
  const hop = opts.hop ?? 256;
  const gateDb = opts.gateDb ?? -35;
  const vocalDefault = opts.vocal ?? true;
  const minMidi = opts.minMidi ?? (vocalDefault ? 48 : 43); // voz: C3; geral: G2
  const maxMidi = opts.maxMidi ?? 88;   // E6
  // foco na voz: só soma harmônicos na faixa onde a voz tem presença
  // (o baixo mora abaixo disso) e dá peso parecido a todos eles (formantes)
  const vocal = opts.vocal ?? true;
  const bandLo = vocal ? 200 : 0, bandHi = vocal ? 3500 : Infinity;
  const harmonics = opts.harmonics ?? (vocal ? 16 : 10);
  // estéreo: a voz quase sempre está no centro; o que está só de um lado pesa menos
  const left = opts.left, right = opts.right;
  const stereo = !!(left && right && left.length === samples.length);
  const voicing = opts.voicing ?? 0.3;  // fração da saliência típica para contar como melodia
  const jumpCost = opts.jumpCost ?? 1.2;
  const topBias = opts.topBias ?? 0.03; // por semitom acima do mínimo
  const restCost = opts.restCost ?? 0.8;

  const nFrames = Math.max(0, Math.floor((samples.length - frameSize) / hop) + 1);
  const K = maxMidi - minMidi + 1;
  const binHz = sampleRate / frameSize;
  const nyq = frameSize / 2;

  // janela de Hann
  const win = new Float32Array(frameSize);
  for (let i = 0; i < frameSize; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1));

  // para cada candidato e harmônico: faixa de bins (±40 cents)
  const ranges = [];
  for (let k = 0; k < K; k++) {
    const f0 = midiToFreq(minMidi + k);
    const list = [];
    for (let h = 1; h <= harmonics; h++) {
      const f = f0 * h;
      if (f > sampleRate * 0.45) break;
      const lo = Math.max(1, Math.floor((f * Math.pow(2, -40 / 1200)) / binHz));
      const hi = Math.min(nyq - 1, Math.ceil((f * Math.pow(2, 40 / 1200)) / binHz));
      const inBand = f >= bandLo && f <= bandHi;
      list.push({ lo, hi, w: inBand ? (vocal ? Math.pow(0.95, h - 1) : Math.pow(0.8, h - 1)) : 0 });
    }
    ranges.push(list);
  }

  const levels = new Float32Array(nFrames);
  const sal = new Float32Array(nFrames * K);
  const best = new Float32Array(nFrames);
  const re = new Float64Array(frameSize), im = new Float64Array(frameSize);
  const re2 = stereo ? new Float64Array(frameSize) : null, im2 = stereo ? new Float64Array(frameSize) : null;
  const mag = new Float32Array(nyq);
  const peaks = new Float32Array(nyq);

  for (let t = 0; t < nFrames; t++) {
    const start = t * hop;
    const frame = samples.subarray(start, start + frameSize);
    levels[t] = rms(frame);

    if (stereo) {
      for (let i = 0; i < frameSize; i++) {
        re[i] = left[start + i] * win[i]; im[i] = 0;
        re2[i] = right[start + i] * win[i]; im2[i] = 0;
      }
      fft(re, im);
      fft(re2, im2);
      for (let i = 0; i < nyq; i++) {
        const a = Math.hypot(re[i], im[i]), b = Math.hypot(re2[i], im2[i]);
        const diff = Math.hypot(re[i] - re2[i], im[i] - im2[i]);
        const center = a + b > 0 ? Math.max(0, 1 - diff / (a + b)) : 0;
        const mid = Math.hypot(re[i] + re2[i], im[i] + im2[i]) / 2;
        mag[i] = Math.sqrt(mid * center * center);
      }
    } else {
      for (let i = 0; i < frameSize; i++) { re[i] = frame[i] * win[i]; im[i] = 0; }
      fft(re, im);
      for (let i = 0; i < nyq; i++) mag[i] = Math.sqrt(Math.hypot(re[i], im[i])); // compressão
    }

    // só picos espectrais contam (ruído de bateria é "espalhado", sem picos claros)
    let mx = 0;
    for (let i = 1; i < nyq - 1; i++) {
      peaks[i] = mag[i] > mag[i - 1] && mag[i] >= mag[i + 1] ? mag[i] : 0;
      if (peaks[i] > mx) mx = peaks[i];
    }
    const floor = mx * 0.1;

    let bestS = 0;
    for (let k = 0; k < K; k++) {
      let s = 0, odd = 0, even = 0, present = 0, inBand = 0;
      const rk = ranges[k];
      for (let h = 0; h < rk.length; h++) {
        const r = rk[h];
        let m = 0;
        for (let b = r.lo; b <= r.hi; b++) if (peaks[b] > m) m = peaks[b];
        if (r.w > 0) inBand++;
        if (m > floor) {
          s += r.w * m;
          if (r.w > 0) present++;
          if (h < 6 && r.w > 0) { if (h % 2 === 0) odd += m; else even += m; }
        }
      }
      // voz tem harmônicos até o agudo; baixo e bumbo se apagam cedo
      if (vocal && inBand > 0) s *= present / inBand;
      // uma oitava abaixo da nota real só "acerta" os harmônicos pares;
      // se os ímpares estão fracos, provavelmente é erro de oitava
      if (even > 0) s *= Math.min(1, odd / (0.7 * even));
      // exige o fundamental (ou o 2º harmônico) presente: reduz erro de oitava para baixo
      const f1 = ranges[k][0], f2 = ranges[k][1];
      let has = 0;
      for (let b = f1.lo; b <= f1.hi; b++) if (peaks[b] > floor) has = 1;
      if (!has && f2) for (let b = f2.lo; b <= f2.hi; b++) if (peaks[b] > floor) has = 0.5;
      s *= has;
      // a melodia costuma ser a voz mais aguda; acompanhamento fica embaixo
      s *= 1 + topBias * k;
      sal[t * K + k] = s;
      if (s > bestS) bestS = s;
    }
    best[t] = bestS;

    if (onProgress && t % 200 === 0) {
      onProgress((0.9 * t) / nFrames);
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  // limiares globais
  let peak = 0;
  for (const l of levels) if (l > peak) peak = l;
  const gate = peak * Math.pow(10, gateDb / 20);
  const sorted = Array.from(best).filter((x) => x > 0).sort((a, b) => a - b);
  const ref = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 1;

  // Viterbi: estados 0..K-1 = notas, K = pausa
  const S = K + 1;
  const cost = new Float32Array(S);
  const next = new Float32Array(S);
  const back = new Uint8Array(nFrames * S);
  const emit = (t, s) => {
    const voiced = levels[t] > gate && best[t] > voicing * ref;
    if (s === K) return voiced ? 1.5 + 2 * Math.min(1, best[t] / ref) : 0;
    const v = sal[t * K + s];
    const p = best[t] > 0 ? v / best[t] : 0;
    return -Math.log(Math.max(p, 0.02)) + (voiced ? 0 : 2.5);
  };
  for (let s = 0; s < S; s++) cost[s] = emit(0, s);
  for (let t = 1; t < nFrames; t++) {
    // melhor nota anterior (para transições baratas de calcular)
    for (let s = 0; s < S; s++) {
      let bc = Infinity, bs = 0;
      for (let p = 0; p < S; p++) {
        let tr = 0;
        if (p !== s) {
          if (p === K || s === K) tr = restCost;
          else tr = jumpCost + 0.08 * Math.abs(p - s);
        }
        const c = cost[p] + tr;
        if (c < bc) { bc = c; bs = p; }
      }
      next[s] = bc + emit(t, s);
      back[t * S + s] = bs;
    }
    let mn = Infinity;
    for (let s = 0; s < S; s++) if (next[s] < mn) mn = next[s];
    for (let s = 0; s < S; s++) cost[s] = next[s] - mn;
    if (onProgress && t % 500 === 0) {
      onProgress(0.9 + (0.1 * t) / nFrames);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  const path = new Int16Array(nFrames);
  let s = 0;
  for (let k = 1; k < S; k++) if (cost[k] < cost[s]) s = k;
  for (let t = nFrames - 1; t >= 0; t--) {
    path[t] = s;
    s = back[t * S + s];
  }

  const frames = new Array(nFrames);
  for (let t = 0; t < nFrames; t++) {
    const k = path[t];
    frames[t] = {
      time: (t * hop + frameSize / 2) / sampleRate,
      midi: k === K ? null : minMidi + k,
      rms: levels[t],
      // re-ataque medido pela energia da própria nota numa janela curta,
      // não pelo volume do mix (a bateria enganaria)
      onset: k === K ? 0 : toneEnergy(samples, t * hop + frameSize / 2, midiToFreq(minMidi + k), sampleRate),
    };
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
export function refineBpm(events, bpm, { spread = 8, min = 85, max = 170 } = {}) {
  // 69 e 138 BPM escrevem a mesma música (semicolcheias vs. colcheias);
  // fica com a versão na faixa comum de andamento, que é mais fácil de ler e editar
  while (bpm < min) bpm *= 2;
  while (bpm > max) bpm /= 2;
  bpm = Math.round(bpm);
  if (events.length < 6) return bpm;
  let best = bpm, bestErr = Infinity;
  for (let b = Math.max(30, bpm - spread); b <= bpm + spread; b++) {
    const step = 60 / b / 4; // semicolcheia em segundos
    const anchor = gridPhase(events, step);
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

/** Erro médio (0..0,25) dos inícios de nota em relação a uma grade de passo `step`, na melhor fase. */
function gridError(events, step) {
  let best = Infinity;
  for (let i = 0; i < 24; i++) {
    const ph = (i / 24) * step;
    let err = 0, wsum = 0;
    for (const e of events) {
      const pos = (e.start - ph) / step;
      const d = pos - Math.round(pos);
      const w = Math.min(4, (e.end - e.start) / step);
      err += d * d * w;
      wsum += w;
    }
    if (wsum > 0) best = Math.min(best, err / wsum);
  }
  return best;
}

/**
 * Acha quanto tempo dura a frase que se repete (em segundos), comparando a
 * linha de notas com ela mesma deslocada. Devolve { period, score } ou null.
 */
export function phrasePeriod(frames, frameDuration, { minSec = 2, maxSec = 14 } = {}) {
  const p = frames.map((f) => (f.midi === null ? -1 : f.midi % 12));
  const minLag = Math.round(minSec / frameDuration);
  // precisa de pelo menos ~3 s sobrepostos para comparar
  const maxLag = Math.min(Math.round(maxSec / frameDuration), p.length - Math.round(3 / frameDuration));
  const scores = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    let match = 0, both = 0;
    for (let t = 0; t + lag < p.length; t++) {
      if (p[t] < 0 || p[t + lag] < 0) continue;
      both++;
      if (p[t] === p[t + lag]) match++;
    }
    scores.push(both > 2 / frameDuration ? match / both : 0);
  }
  if (!scores.length) return null;
  const max = Math.max(...scores);
  const sorted = [...scores].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  // só vale repetição nítida: pico alto e bem acima do resto
  if (max < 0.6 || max - median < 0.25) return null;
  // primeiro pico perto do máximo (o dobro da frase também repete)
  for (let i = 1; i < scores.length - 1; i++) {
    if (scores[i] >= 0.9 * max && scores[i] >= scores[i - 1] && scores[i] >= scores[i + 1]) {
      // refina com interpolação parabólica
      const a = scores[i - 1], b = scores[i], c = scores[i + 1];
      const den = a + c - 2 * b;
      const off = den !== 0 ? (a - c) / (2 * den) : 0;
      return { period: (minLag + i + off) * frameDuration, score: b };
    }
  }
  return null;
}

/**
 * Andamento final. Usa a repetição das frases (a frase tem um número redondo
 * de tempos: 8, 12, 16, 24, 32) e o encaixe dos ataques na grade para decidir.
 * Sem repetição clara, varre 85–170 BPM pelo encaixe na grade.
 */
export function estimateTempo(frames, frameDuration, events, { min = 85, max = 170 } = {}) {
  if (events.length < 6) return refineBpm(events, estimateBpm(frames, frameDuration));
  const fit = (b) => gridError(events, 60 / b / 2); // grade de colcheia
  const fine = (b) => {
    let best = b, be = Infinity;
    for (let d = -2; d <= 2; d += 0.5) {
      const e = fit(b + d) + 0.002 * Math.abs(d);
      if (e < be) { be = e; best = b + d; }
    }
    return { bpm: best, err: be };
  };

  const rep = phrasePeriod(frames, frameDuration);
  if (rep) {
    // frase de 16 tempos (4 compassos de 4/4) é a mais comum
    const prior = { 16: 1, 8: 1.15, 32: 1.15, 12: 1.35, 24: 1.35, 48: 1.5, 64: 1.5, 4: 1.6, 6: 1.6 };
    let best = null;
    for (const [beats, w] of Object.entries(prior)) {
      const b = (Number(beats) * 60) / rep.period;
      if (b < min || b > max) continue;
      const r = fine(b);
      const score = r.err * w;
      if (!best || score < best.score) best = { bpm: r.bpm, score };
    }
    if (best) return Math.round(best.bpm);
  }
  let best = min, be = Infinity;
  for (let b = min; b <= max; b++) {
    const e = fit(b);
    if (e < be) { be = e; best = b; }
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
  // re-ataque = o volume da nota CAI (vale) e depois volta a subir.
  // Comparar com o mínimo desde o começo da nota (o próprio ataque) quebrava
  // notas sustentadas que só cresciam um pouco (fole da sanfona, voz).
  let peak = 0, dip = Infinity;
  for (let i = 0; i < midis.length; i++) {
    const m = midis[i];
    const level = frames[i].onset ?? frames[i].rms;
    const reattack =
      splitRepeats && cur && m !== null && m === cur.midi &&
      i - cur.startFrame >= 2 && dip < peak * 0.6 && level > dip * attackRatio;
    if (!cur || m !== cur.midi || reattack) {
      if (cur) runs.push(cur);
      cur = { midi: m, startFrame: i, endFrame: i + 1, reattack: !!reattack };
      peak = level;
      dip = level;
    } else {
      cur.endFrame = i + 1;
      if (level > peak) { peak = level; dip = level; } else dip = Math.min(dip, level);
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

/**
 * Corrige notas que pulam uma oitava sozinhas (D5 D4 D5…): nenhuma voz faz
 * isso a cada colcheia; é o detector confundindo a nota com a oitava dela.
 * Programação dinâmica: cada nota pode subir/descer 12 semitons com um custo
 * pequeno; saltos grandes entre vizinhas custam caro.
 */
export function smoothOctaves(events, { shiftCost = 2, leapFree = 7 } = {}) {
  if (events.length < 3) return events;
  const shifts = [-12, 0, 12];
  const n = events.length;
  const cost = shifts.map((sh) => (sh ? shiftCost : 0));
  const back = [];
  for (let i = 1; i < n; i++) {
    const row = [], next = [];
    for (let a = 0; a < 3; a++) {
      let best = Infinity, arg = 1;
      for (let b = 0; b < 3; b++) {
        const leap = Math.abs(events[i].midi + shifts[a] - (events[i - 1].midi + shifts[b]));
        const c = cost[b] + Math.max(0, leap - leapFree);
        if (c < best) { best = c; arg = b; }
      }
      next.push(best + (shifts[a] ? shiftCost : 0));
      row.push(arg);
    }
    back.push(row);
    for (let a = 0; a < 3; a++) cost[a] = next[a];
  }
  let a = cost.indexOf(Math.min(...cost));
  const out = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = { ...events[i], midi: events[i].midi + shifts[a] };
    if (i > 0) a = back[i - 1][a];
  }
  return out;
}

/**
 * Leva a melodia para a faixa onde o buzzer soa bem.
 * Primeiro move a melodia INTEIRA em oitavas (mantém o desenho dela);
 * só as notas que ainda ficarem de fora são dobradas uma a uma.
 */
export function fitRange(events, { transpose = 0, low = null, high = null } = {}) {
  let evs = events.map((e) => ({ ...e, midi: e.midi + transpose }));
  if (low !== null && high !== null && evs.length) {
    let bestShift = 0, bestScore = -Infinity;
    for (let sh = -48; sh <= 48; sh += 12) {
      let inside = 0;
      for (const e of evs) {
        const d = e.end - e.start; // ponderado pela duração
        if (e.midi + sh >= low && e.midi + sh <= high) inside += d;
      }
      const score = inside - 1e-6 * Math.abs(sh);
      if (score > bestScore) { bestScore = score; bestShift = sh; }
    }
    evs = evs.map((e) => ({ ...e, midi: e.midi + bestShift }));
  }
  return evs.map((e) => {
    let m = e.midi;
    if (low !== null) while (m < low) m += 12;
    if (high !== null) while (m > high) m -= 12;
    return { ...e, midi: m };
  });
}

// ---------- quantização ----------

function gridPhase(events, step) {
  let best = 0, bestErr = Infinity;
  for (let i = 0; i < 16; i++) {
    const phase = (i / 16) * step;
    let err = 0;
    for (const e of events) {
      const pos = (e.start - phase) / step;
      const d = pos - Math.round(pos);
      // notas longas pesam mais: são as que a gente ouve como "o tempo"
      err += d * d * Math.min(4, (e.end - e.start) / step);
    }
    if (err < bestErr) { bestErr = err; best = phase; }
  }
  return best;
}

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

const SINGLE_UNITS = DURATIONS.map((d) => d.units); // decrescente

/**
 * O formato não tem ligadura: uma duração como 5 semicolcheias vira duas
 * notas e o buzzer re-ataca no meio. Para a nota se sustentar inteira,
 * ajusta cada nota para o valor único mais próximo (semínima, colcheia
 * pontuada…), tirando ou dando tempo à pausa seguinte. Se não houver pausa,
 * aceita atrasar a próxima nota em até um passo da grade.
 */
function sustainNotes(placed, grid) {
  // legato: uma folga de até um passo da grade entre duas notas é imprecisão
  // da medição, não pausa; a nota anterior segue soando até a próxima
  for (let i = 0; i + 1 < placed.length; i++) {
    const gap = placed[i + 1].start - placed[i].end;
    if (gap > 0 && gap <= grid) placed[i].end = placed[i + 1].start;
  }
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i];
    const len = p.end - p.start;
    if (len > 48 || SINGLE_UNITS.includes(len)) continue;
    const up = [...SINGLE_UNITS].reverse().find((u) => u >= len);
    const down = SINGLE_UNITS.find((u) => u <= len);
    const next = placed[i + 1];
    const room = next ? next.start - p.end : Infinity;
    const grow = up - len, shrink = len - down;

    const canDelayNext = next && grow <= grid && next.end - (p.start + up) >= grid;
    if (grow <= room && grow <= shrink) {
      p.end = p.start + up;                       // ocupa parte da pausa seguinte
    } else if (canDelayNext && grow <= shrink) {
      p.end = p.start + up;                       // segura a nota e atrasa um pouco a próxima
      next.start = p.end;
    } else if (shrink <= Math.max(grid, len / 4)) {
      p.end = p.start + down;                     // sobra vira uma pausa curta
    } else if (grow <= room) {
      p.end = p.start + up;
    } else if (next && grow <= grid && next.end - (p.start + up) >= grid) {
      p.end = p.start + up;                       // empurra a próxima nota um pouquinho
      next.start = p.end;
    }
    // senão: fica dividida (raro: notas muito longas ou muito apertadas)
  }
}

/**
 * Converte eventos (segundos) em tokens { note, units, label } alinhados
 * a uma grade rítmica. grid = unidades por passo (1 = fusa, 2 = semicolcheia...).
 */
export function quantize(events, bpm, { grid = 2, trimLeadingSilence = true, sustain = true } = {}) {
  const unitSec = 60 / bpm / 8; // semínima = 8 unidades
  // fase da grade: a que deixa os inícios das notas mais perto das linhas
  // (ancorar na primeira nota falha quando ela é um ruído da introdução)
  const anchor = events.length ? gridPhase(events, unitSec * grid) : 0;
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

  if (sustain) sustainNotes(placed, grid);

  const tokens = [];
  let cursor = placed.length && trimLeadingSilence ? placed[0].start : 0;
  for (const p of placed) {
    if (p.start > cursor) {
      for (const d of splitUnits(p.start - cursor)) tokens.push({ note: "R", units: d.units, label: d.label });
    }
    const name = midiToName(p.midi);
    splitUnits(p.end - p.start).forEach((d, i) => {
      // tie = continuação da mesma nota (o buzzer vai re-atacar aqui)
      tokens.push({ note: name, units: d.units, label: d.label, tie: i > 0 });
    });
    cursor = p.end;
  }
  // onde (em segundos do trecho analisado) a primeira nota/pausa começa,
  // para tocar o preview junto com o original
  tokens.startSec = placed.length ? anchor + (trimLeadingSilence ? placed[0].start : 0) * unitSec : 0;
  return tokens;
}

// ---------- saída ----------

function jsString(s) {
  return JSON.stringify(String(s ?? ""));
}

/**
 * Formata as notas com uma linha por compasso.
 * beats = tempos (semínimas) por compasso; pickup = notas antes do 1º compasso.
 */
export function formatNotes(tokens, { indent = "    ", beats = 4, pickup = 0 } = {}) {
  const unitsPerLine = beats * 8;
  const lines = [];
  let rest = tokens;
  if (pickup > 0) {
    lines.push(indent + tokens.slice(0, pickup).map((t) => `${t.note}:${t.label}`).join(" "));
    rest = tokens.slice(pickup);
  }
  let line = [];
  let acc = 0;
  for (const t of rest) {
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

export function buildSongModule({ title, artist, emoji, bpm, tokens, beats = 4, pickup = 0 }) {
  const out = ["module.exports = {", `  title: ${jsString(title || "Sem título")},`];
  if (artist) out.push(`  artist: ${jsString(artist)},`);
  if (emoji) out.push(`  emoji: ${jsString(emoji)},`);
  out.push(`  bpm: ${Math.round(bpm)},`);
  if (beats !== 4) out.push(`  beats: ${beats},  // só o testador usa: compasso ${beats}/4`);
  if (pickup > 0) out.push(`  pickup: ${pickup}, // só o testador usa: ${pickup} nota(s) antes do 1º compasso`);
  out.push("  notes: `");
  out.push(formatNotes(tokens, { beats, pickup }));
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
