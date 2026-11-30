import { test } from "node:test";
import assert from "node:assert/strict";
import {
  yin, midiToName, nameToMidi, midiToFreq, splitUnits, quantize, parseNotes,
  analyzePitch, framesToEvents, estimateBpm, buildSongModule, parseSongModule, fitRange, slugify,
} from "../src/core.js";

const SR = 11025;

/** Sintetiza uma melodia (no próprio formato) como onda com harmônicos. */
function synth(text, bpm) {
  const { notes } = parseNotes(text, bpm);
  const total = notes.reduce((a, n) => a + n.seconds, 0);
  const out = new Float32Array(Math.ceil(total * SR) + SR);
  let t = 0;
  for (const n of notes) {
    const len = Math.floor(n.seconds * SR);
    const start = Math.floor(t * SR);
    if (n.freq) {
      const sound = Math.floor(len * 0.9); // pequena separação entre notas
      for (let i = 0; i < sound; i++) {
        const ph = (2 * Math.PI * n.freq * i) / SR;
        const env = Math.min(1, i / 40, (sound - i) / 40);
        out[start + i] = env * (0.6 * Math.sin(ph) + 0.25 * Math.sin(2 * ph) + 0.1 * Math.sin(3 * ph));
      }
    }
    t += n.seconds;
  }
  return out;
}

test("nomes de nota", () => {
  assert.equal(midiToName(69), "A4");
  assert.equal(midiToName(60), "C4");
  assert.equal(midiToName(78), "F#5");
  assert.equal(nameToMidi("Bb3"), nameToMidi("A#3"));
  assert.equal(Math.round(midiToFreq(nameToMidi("A4"))), 440);
});

test("YIN acha a fundamental", () => {
  for (const f of [196, 440, 659.25, 1046.5]) {
    const frame = new Float32Array(1024).map((_, i) => Math.sin((2 * Math.PI * f * i) / SR));
    const r = yin(frame, SR);
    assert.ok(Math.abs(r.freq - f) / f < 0.01, `${f} -> ${r.freq}`);
  }
});

test("splitUnits usa pontuadas", () => {
  assert.deepEqual(splitUnits(12).map((d) => d.label), ["4."]);
  assert.deepEqual(splitUnits(10).map((d) => d.label), ["4", "16"]);
  assert.deepEqual(splitUnits(64).map((d) => d.label), ["1.", "2"]);
});

test("parseNotes aceita os dois jeitos de ponto e marca erros", () => {
  const { notes, errors } = parseNotes("C4:4 C4:4. C4:-4 R:8 X9:4 C4:3", 120);
  assert.equal(notes.length, 4);
  assert.equal(notes[0].seconds, 0.5);
  assert.equal(notes[1].seconds, 0.75);
  assert.equal(notes[2].seconds, 0.75);
  assert.equal(notes[3].freq, null);
  assert.deepEqual(errors, ["X9:4", "C4:3"]);
});

test("quantize preenche pausas e alinha à grade", () => {
  const tokens = quantize(
    [{ start: 0.0, end: 0.24, midi: 76 }, { start: 0.51, end: 0.76, midi: 72 }],
    120,
  );
  assert.deepEqual(tokens.map((t) => `${t.note}:${t.label}`), ["E5:8", "R:8", "C5:8"]);
});

test("ponta a ponta: melodia sintetizada volta igual", async () => {
  const bpm = 120;
  const melody = "E5:8 E5:8 R:8 E5:8 R:8 C5:8 E5:4 G5:4 R:4 G4:4 C5:4. G4:8 R:4 E4:4";
  const audio = synth(melody, bpm);
  const { frames, frameDuration } = await analyzePitch(audio, SR);
  const events = framesToEvents(frames, frameDuration);
  const tokens = quantize(events, bpm);
  const got = tokens.map((t) => `${t.note}:${t.label}`).join(" ");
  // a última nota pode ser encurtada pelo fim do arquivo; o resto tem que bater
  assert.equal(got.split(" ").slice(0, -1).join(" "), melody.split(" ").slice(0, -1).join(" "));
});

test("estimateBpm chega perto do andamento", async () => {
  const bpm = 100;
  const melody = Array.from({ length: 32 }, (_, i) => `${["C5", "E5", "G5", "E5"][i % 4]}:4`).join(" ");
  const { frames, frameDuration } = await analyzePitch(synth(melody, bpm), SR);
  const est = estimateBpm(frames, frameDuration);
  const ok = [bpm, bpm * 2, bpm / 2].some((b) => Math.abs(est - b) <= 3);
  assert.ok(ok, `estimou ${est}`);
});

test("fitRange dobra oitavas", () => {
  const ev = fitRange([{ midi: 40 }, { midi: 100 }], { low: 60, high: 95 });
  assert.deepEqual(ev.map((e) => e.midi), [64, 88]);
});

test("módulo gerado é JS válido e relido certo", () => {
  const src = buildSongModule({
    title: 'Tema "teste"', artist: "Eu", emoji: "🎸", bpm: 128,
    tokens: [{ note: "C5", units: 8, label: "4" }, { note: "R", units: 8, label: "4" }],
  });
  const mod = { exports: {} };
  new Function("module", src)(mod);
  assert.equal(mod.exports.title, 'Tema "teste"');
  assert.equal(mod.exports.bpm, 128);
  assert.equal(mod.exports.notes.trim(), "C5:4 R:4");
  assert.deepEqual(parseSongModule(src), { bpm: 128, notes: mod.exports.notes });
});

test("slugify", () => {
  assert.equal(slugify("Canção do Mário!"), "cancao-do-mario");
});

test("refineBpm acerta o andamento exato", async () => {
  const { refineBpm } = await import("../src/core.js");
  const bpm = 140;
  const melody = "E5:8 E5:8 R:8 E5:8 R:8 C5:8 E5:4 G5:4 R:4 G4:4 R:4 C5:4. G4:8 R:4 E4:4. A4:8 R:8 B4:8";
  const { frames, frameDuration } = await analyzePitch(synth(melody, bpm), SR);
  const events = framesToEvents(frames, frameDuration);
  for (const start of [136, 143]) {
    const got = refineBpm(events, start);
    assert.ok(Math.abs(got - bpm) <= 1, `${start} -> ${got}`);
  }
});

test("modo banda: acha a melodia no meio de acordes, baixo e bateria", async () => {
  const { synthBand, frameAccuracy, SR: BSR } = await import("./band.mjs");
  const { analyzeMelody } = await import("../src/core.js");
  const mel = "E5:4 D5:8 C5:8 D5:4 E5:4 E5:4 E5:2 D5:4 D5:4 D5:2 E5:4 G5:4 G5:2 E5:4 D5:8 C5:8 D5:4 E5:4";
  for (const accomp of [1, 1.5]) {
    const { audio, truth } = synthBand(mel, 110, { accomp });
    const { frames, frameDuration } = await analyzeMelody(audio, BSR);
    const acc = frameAccuracy(framesToEvents(frames, frameDuration), truth);
    assert.ok(acc > 0.9, `acomp ${accomp}: ${(acc * 100).toFixed(1)}%`);
  }
  const { audio } = synthBand(mel, 110);
  const { frames, frameDuration } = await analyzeMelody(audio, BSR);
  const got = quantize(framesToEvents(frames, frameDuration), 110).map((t) => `${t.note}:${t.label}`);
  // tirando o acorde da introdução, as notas repetidas e o ritmo têm que bater
  assert.equal(got.filter((x) => x !== "G4:16").slice(0, 12).join(" "), mel.split(" ").slice(0, 12).join(" "));
});

test("notas sustentadas não são picotadas pela quantização", () => {
  // 5 semicolcheias (0,625 s a 120 BPM) seguidas de pausa: vira uma nota só
  const tokens = quantize(
    [{ start: 0, end: 0.62, midi: 72 }, { start: 1.0, end: 1.25, midi: 74 }],
    120,
  );
  const notes = tokens.filter((t) => t.note !== "R");
  assert.equal(notes.length, 2, tokens.map((t) => `${t.note}:${t.label}`).join(" "));
  assert.ok(!tokens.some((t) => t.tie));
  // sem sustain, o comportamento antigo picotava
  const old = quantize([{ start: 0, end: 0.62, midi: 72 }, { start: 1.0, end: 1.25, midi: 74 }], 120, { sustain: false });
  assert.ok(old.some((t) => t.tie));
});

test("foco na voz: baixo forte na mesma região não rouba a melodia", async () => {
  const { synthVocalMix, SR: BSR } = await import("./band.mjs");
  const { analyzeMelody, smoothOctaves } = await import("../src/core.js");
  const mel = "D4:4 D4:8 E4:8 F4:4 E4:4 D4:4 C4:8 A3:8 C4:2 D4:4 D4:8 E4:8 F4:4 G4:4 E4:2. R:4 A3:4 C4:8 D4:8 E4:4 D4:4 C4:4 A3:4 G3:2";
  const { left, right, truth } = synthVocalMix(mel, 96, { bassGain: 1 });
  const mono = left.map((v, i) => (v + right[i]) / 2);
  const { frames, frameDuration } = await analyzeMelody(mono, BSR, { left, right });
  const ev = smoothOctaves(framesToEvents(frames, frameDuration, { attackRatio: 3 }));
  let ok = 0, tot = 0;
  for (let t = 0; t < truth.at(-1).end; t += 0.01) {
    const g = truth.find((x) => t >= x.start + 0.04 && t < x.end - 0.04);
    if (!g) continue;
    tot++;
    const e = ev.find((x) => t >= x.start && t < x.end);
    if (e && e.midi === g.midi) ok++;
  }
  assert.ok(ok / tot > 0.9, `acerto ${((100 * ok) / tot).toFixed(1)}%`);
});

test("smoothOctaves tira o vai e vem de oitava e preserva arpejo", async () => {
  const { smoothOctaves, nameToMidi: n2m, midiToName: m2n } = await import("../src/core.js");
  const ev = (s) => s.split(" ").map((x, i) => ({ start: i, end: i + 1, midi: n2m(x) }));
  const names = (e) => e.map((x) => m2n(x.midi)).join(" ");
  assert.equal(names(smoothOctaves(ev("D5 D4 D5 D4 D5"))), "D5 D5 D5 D5 D5");
  assert.equal(names(smoothOctaves(ev("C4 E4 G4 C5 E5 G5 C5 G4 E4 C4"))), "C4 E4 G4 C5 E5 G5 C5 G4 E4 C4");
});

test("fitRange move a melodia inteira em vez de dobrar nota por nota", () => {
  // voz em torno de A3–F4: dobrar nota a nota criaria saltos (A3->A4 ao lado de D4)
  const ev = ["A3", "D4", "E4", "F4", "D4", "A3"].map((x, i) => ({ start: i, end: i + 1, midi: nameToMidi(x) }));
  const out = fitRange(ev, { low: nameToMidi("C4"), high: nameToMidi("B6") });
  assert.deepEqual(out.map((e) => midiToName(e.midi)), ["A4", "D5", "E5", "F5", "D5", "A4"]);
});

test("andamento pela repetição da frase (não cai na metade nem em encaixe por acaso)", async () => {
  const { synthBand, SR: BSR } = await import("./band.mjs");
  const { analyzeMelody, estimateTempo, phrasePeriod } = await import("../src/core.js");
  // frase de 4 compassos (16 tempos), tocada duas vezes, a 138 BPM
  const phrase = "E5:4 F5:8 E5:8 D5:4. C5:8 E5:8 C5:8 F5:8 E5:8 D5:2 D5:8 C5:8 D5:8 C5:8 E5:2 E5:8 F5:8 E5:8 D5:8 C5:2";
  const { audio } = synthBand(`${phrase} ${phrase}`, 138, { accomp: 0.6 });
  const { frames, frameDuration } = await analyzeMelody(audio, BSR, { vocal: false });
  const ev = framesToEvents(frames, frameDuration, { attackRatio: 3 });
  const rep = phrasePeriod(frames, frameDuration);
  assert.ok(rep && Math.abs(rep.period - (16 * 60) / 138) < 0.15, JSON.stringify(rep));
  const bpm = estimateTempo(frames, frameDuration, ev);
  assert.ok(Math.abs(bpm - 138) <= 2, `estimou ${bpm}`);
});
