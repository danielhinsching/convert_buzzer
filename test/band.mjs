// Gera uma "banda" sintética com gabarito: melodia tipo voz + acordes + baixo + bateria.
import { parseNotes, freqToMidi } from "../src/core.js";

export const SR = 11025;

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

export function synthBand(melody, bpm, { seed = 1, accomp = 1 } = {}) {
  const rand = rng(seed);
  const { notes } = parseNotes(melody, bpm);
  const total = notes.reduce((a, n) => a + n.seconds, 0) + 1;
  const out = new Float32Array(Math.ceil(total * SR));
  const truth = []; // { start, end, midi }

  // melodia: 6 harmônicos, vibrato, ataque suave (tipo voz)
  let t = 0.25;
  for (const n of notes) {
    if (n.freq) {
      const st = Math.floor(t * SR), len = Math.floor(n.seconds * 0.92 * SR);
      let ph = 0;
      for (let i = 0; i < len && st + i < out.length; i++) {
        const vib = 1 + 0.006 * Math.sin((2 * Math.PI * 5.5 * i) / SR) * Math.min(1, i / (0.15 * SR));
        ph += (2 * Math.PI * n.freq * vib) / SR;
        const env = Math.min(1, i / 300, (len - i) / 300);
        let v = 0;
        for (let h = 1; h <= 6; h++) v += Math.sin(h * ph) * [1, 0.7, 0.5, 0.35, 0.25, 0.15][h - 1];
        out[st + i] += 0.35 * env * v;
      }
      truth.push({ start: t, end: t + n.seconds * 0.92, midi: Math.round(freqToMidi(n.freq)) });
    }
    t += n.seconds;
  }

  // acompanhamento: progressão C - Am - F - G, um acorde por compasso
  const bar = (60 / bpm) * 4;
  const chords = [[48, 52, 55], [45, 48, 52], [41, 45, 48], [43, 47, 50]];
  for (let b = 0; b * bar < total; b++) {
    const ch = chords[b % 4];
    const st = Math.floor(b * bar * SR), len = Math.floor(bar * SR);
    for (const m of ch) {
      const f = 440 * 2 ** ((m + 12 - 69) / 12); // pad uma oitava acima
      for (let i = 0; i < len && st + i < out.length; i++) {
        const ph = (2 * Math.PI * f * i) / SR;
        out[st + i] += accomp * 0.12 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.3 * Math.sin(3 * ph));
      }
    }
    // baixo em semínimas
    const fb = 440 * 2 ** ((ch[0] - 12 - 69) / 12);
    for (let q = 0; q < 4; q++) {
      const s2 = st + Math.floor((q * bar * SR) / 4), l2 = Math.floor((bar * SR) / 4 * 0.8);
      for (let i = 0; i < l2 && s2 + i < out.length; i++) {
        out[s2 + i] += accomp * 0.5 * Math.exp(-i / (0.2 * SR)) * Math.sin((2 * Math.PI * fb * i) / SR);
      }
      // bateria: bumbo + chimbal (ruído)
      for (let i = 0; i < 0.08 * SR && s2 + i < out.length; i++) {
        out[s2 + i] += accomp * 0.6 * Math.exp(-i / (0.03 * SR)) * Math.sin((2 * Math.PI * (60 + 80 * Math.exp(-i / 300)) * i) / SR);
      }
      const hh = s2 + Math.floor((bar * SR) / 8);
      for (let i = 0; i < 0.05 * SR && hh + i < out.length; i++) {
        out[hh + i] += accomp * 0.25 * Math.exp(-i / (0.01 * SR)) * (rand() * 2 - 1);
      }
    }
  }
  return { audio: out, truth };
}

/** % de frames com voz no gabarito em que a nota detectada (classe + oitava) bate. */
export function frameAccuracy(events, truth) {
  let ok = 0, total = 0;
  for (let t = 0; t < truth.at(-1).end; t += 0.01) {
    const g = truth.find((x) => t >= x.start + 0.04 && t < x.end - 0.04);
    if (!g) continue;
    total++;
    const e = events.find((x) => t >= x.start && t < x.end);
    if (e && e.midi === g.midi) ok++;
  }
  return ok / total;
}

/**
 * Caso "voz masculina + baixo forte": voz no centro (C3–E4, harmônicos ricos,
 * vibrato), baixo também no centro tocando a própria linha (G2–D3) bem alto,
 * teclado e violão abertos nos lados e bateria. Devolve { left, right, truth }.
 */
export function synthVocalMix(melody, bpm, { seed = 2, bassGain = 1 } = {}) {
  const rand = rng(seed);
  const { notes } = parseNotes(melody, bpm);
  const total = notes.reduce((a, n) => a + n.seconds, 0) + 1;
  const N = Math.ceil(total * SR);
  const L = new Float32Array(N), R = new Float32Array(N);
  const truth = [];
  let t = 0.25;
  for (const n of notes) {
    if (n.freq) {
      const st = Math.floor(t * SR), len = Math.floor(n.seconds * 0.92 * SR);
      let ph = 0;
      for (let i = 0; i < len && st + i < N; i++) {
        const vib = 1 + 0.01 * Math.sin((2 * Math.PI * 5.5 * i) / SR) * Math.min(1, i / (0.2 * SR));
        ph += (2 * Math.PI * n.freq * vib) / SR;
        const env = Math.min(1, i / 300, (len - i) / 300);
        let v = 0;
        // fundamental fraca, harmônicos médios fortes (formantes de voz)
        const amp = [0.4, 1, 0.8, 0.6, 0.7, 0.5, 0.35, 0.3, 0.2, 0.15];
        for (let h = 1; h <= 10; h++) if (n.freq * h < 5000) v += amp[h - 1] * Math.sin(h * ph);
        L[st + i] += 0.18 * env * v; R[st + i] += 0.18 * env * v;
      }
      truth.push({ start: t, end: t + n.seconds * 0.92, midi: Math.round(freqToMidi(n.freq)) });
    }
    t += n.seconds;
  }
  const bar = (60 / bpm) * 4;
  const chords = [[43, 47, 50], [45, 48, 52], [41, 45, 48], [38, 42, 45]]; // G Am F D
  const bassLine = [43, 50, 45, 52, 41, 48, 38, 45];
  for (let b = 0; b * bar < total; b++) {
    const ch = chords[b % 4];
    const st = Math.floor(b * bar * SR), len = Math.floor(bar * SR);
    // teclado à esquerda, violão (arpejo) à direita
    for (const m of ch) {
      const f = 440 * 2 ** ((m + 12 - 69) / 12);
      for (let i = 0; i < len && st + i < N; i++) {
        const ph = (2 * Math.PI * f * i) / SR;
        L[st + i] += 0.12 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.3 * Math.sin(3 * ph));
      }
    }
    for (let k = 0; k < 8; k++) {
      const m = ch[k % 3] + 12;
      const f = 440 * 2 ** ((m - 69) / 12);
      const s2 = st + Math.floor((k * len) / 8);
      for (let i = 0; i < len / 8 && s2 + i < N; i++) {
        const ph = (2 * Math.PI * f * i) / SR;
        R[s2 + i] += 0.25 * Math.exp(-i / (0.25 * SR)) * (Math.sin(ph) + 0.6 * Math.sin(2 * ph) + 0.4 * Math.sin(3 * ph) + 0.2 * Math.sin(4 * ph));
      }
    }
    // baixo no centro, colcheias de semínima, timbre rico
    for (let q = 0; q < 4; q++) {
      const m = bassLine[(b * 2 + (q >> 1)) % bassLine.length];
      const fb = 440 * 2 ** ((m - 69) / 12);
      const s2 = st + Math.floor((q * len) / 4), l2 = Math.floor((len / 4) * 0.9);
      for (let i = 0; i < l2 && s2 + i < N; i++) {
        const ph = (2 * Math.PI * fb * i) / SR;
        const v = bassGain * 0.5 * Math.exp(-i / (0.5 * SR)) *
          (Math.sin(ph) + 0.8 * Math.sin(2 * ph) + 0.6 * Math.sin(3 * ph) + 0.4 * Math.sin(4 * ph) + 0.25 * Math.sin(5 * ph));
        L[s2 + i] += v; R[s2 + i] += v;
      }
      for (let i = 0; i < 0.08 * SR && s2 + i < N; i++) {
        const v = 0.6 * Math.exp(-i / (0.03 * SR)) * Math.sin((2 * Math.PI * (60 + 80 * Math.exp(-i / 300)) * i) / SR);
        L[s2 + i] += v; R[s2 + i] += v;
      }
      const hh = s2 + Math.floor(len / 8);
      for (let i = 0; i < 0.05 * SR && hh + i < N; i++) {
        const v = 0.2 * Math.exp(-i / (0.01 * SR)) * (rand() * 2 - 1);
        L[hh + i] += v * 0.7; R[hh + i] += v;
      }
    }
  }
  return { left: L, right: R, truth };
}
