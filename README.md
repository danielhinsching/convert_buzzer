# convert_buzzer

Interface web que transforma um vídeo (MP4) ou áudio em notas prontas para o
buzzer do ESP32, no formato do Jukebox da porta (`songs/<id>.js`).

Tudo roda no navegador: o arquivo não é enviado para servidor nenhum.

## Usar

```bash
npm start          # serve a pasta em http://localhost:3000
# ou qualquer servidor estático: python3 -m http.server
```

Precisa ser servido por HTTP (abrir o `index.html` direto pelo `file://`
não carrega os módulos JS). Dá para publicar como site estático no
GitHub Pages ou na Vercel sem build.

1. Solta o MP4 na página (também aceita MOV, MP3, WAV, OGG, WEBM).
2. Escolhe o trecho. Por padrão pega o primeiro minuto.
3. Confere o BPM (é detectado sozinho, mas dá pra fixar).
4. Clica em **Tocar como buzzer** para ouvir com onda quadrada, do jeito que o ESP vai tocar,
   ou em **Tocar junto com o original** para ouvir o buzzer por cima da música e achar
   na hora qualquer nota ou troca fora do lugar.
5. **Copiar código** ou **Baixar .js** e salvar em `songs/<id>.js`.

O código na caixa de texto pode ser editado; o preview e o desenho das notas
usam o que estiver ali.

### Ajustes

| Ajuste | Para que serve |
| --- | --- |
| Tipo de áudio | **Música com voz** acha o cantor no meio dos instrumentos; **solo de instrumento** (sanfona, teclado, guitarra) usa o espectro inteiro; **melodia solo** é melhor para assobio, flauta, toque de celular. |
| Pausas entre frases | (modo banda) quanto mais, mais trechos sem melodia viram `R`. |
| Compasso / notas antes do 1º compasso | Escrevem `beats` e `pickup` (usados pelo testador) e quebram uma linha por compasso. |
| Trecho | Recorta a parte da música; ajuda a ficar abaixo de 600 notas. |
| BPM / nota mais curta | Grade rítmica usada para arredondar as durações. |
| Sensibilidade | Abaixo desse volume (relativo ao pico) vira pausa. |
| Ignorar notas menores que | Remove "piscadas" de pitch entre notas. |
| Focar na voz/melodia | Filtro passa-faixa (150 Hz a 2,5 kHz) antes de analisar. |
| Separar notas repetidas | Quebra notas iguais seguidas quando o volume re-ataca. |
| Transpor / manter entre C4 e B6 | Leva tudo para a faixa onde o buzzer soa bem. |

### Como acha a melodia

- **Música com voz:** espectro de cada trecho e, para cada nota candidata,
  a soma da energia dos seus harmônicos. Para focar no cantor:
  - só conta o que está **no centro do estéreo** (onde a voz fica; violões e
    teclados costumam estar abertos);
  - só conta harmônicos entre 200 Hz e 3,5 kHz e favorece notas com
    harmônicos até o agudo (a voz tem; baixo e bumbo não);
  - ignora notas abaixo de C3.

  Depois, um Viterbi escolhe o caminho de notas mais contínuo (com pausa),
  e uma passada final desfaz saltos de oitava isolados (D5 D4 D5…).
- **Faixa do buzzer:** a melodia inteira é movida em oitavas para caber
  entre C4 e B6; só notas que ainda escapem são dobradas uma a uma.
- **Melodia solo:** YIN, quadro a quadro.

**Andamento:** procura a frase que se repete na música e escolhe o BPM em
que ela tem um número redondo de tempos (16, de preferência), usando o
encaixe dos ataques na grade para desempatar. Fica sempre entre 85 e 170
BPM (69 e 138 escrevem a mesma música; 138 é mais fácil de ler).

As notas se **sustentam** pelo tempo inteiro: como o formato não tem
ligadura, cada nota é ajustada para um valor único (semínima, colcheia
pontuada…) em vez de virar duas notas iguais, que o buzzer re-atacaria.
Folgas de até uma semicolcheia entre notas viram continuação da nota
(legato), e só conta como nota repetida quando o volume cai e volta a subir.

### Limites

O buzzer toca uma nota por vez, então o conversor fica com a melodia
principal. Em música mixada, confere o resultado ouvindo e corrige as notas
que escaparem direto na caixa de código.

Se passar de 600 notas, a saída é cortada nas primeiras 600.

## Estrutura

```
index.html      página
style.css       visual
src/core.js     análise e formatação (funções puras, testadas)
src/app.js      interface: leitura do arquivo, piano roll, preview
test/           testes com node:test (inclui uma banda sintética com gabarito)
```

```bash
npm test
```

---

# Jukebox da porta

Músicas tocadas no buzzer do ESP32 pelo easter egg do site
(Konami code ↑↑↓↓←→←→BA, ou 7 toques no logo do header).

## Adicionar uma música

Crie `songs/<id>.js`. O nome do arquivo vira o id. Não precisa
regravar o ESP: ele recebe só a lista de notas pronta.

```js
module.exports = {
  title: "Nome da música",
  artist: "Artista",   // opcional
  emoji: "🎸",         // opcional
  bpm: 120,
  notes: `
    E5:8 E5:8 R:8 E5:8 R:8 C5:8 E5:4
  `,
};
```

Formato de cada nota: `NOTA:DURAÇÃO`.

- **Nota**: `C4`, `F#5`, `Bb3`… (A4 = 440 Hz). `R` = pausa.
- **Duração**: `1` semibreve, `2` mínima, `4` semínima, `8` colcheia,
  `16` semicolcheia, `32`. Com ponto (`8.` ou `-8`) dura 1,5x.
- Máximo de 600 notas por música (limite do firmware).

## Testar antes de subir

Cola o conteúdo do `songs/<id>.js` na caixa de código do conversor e
clica em **Tocar como buzzer**. Notas fora do formato aparecem em vermelho
logo abaixo da caixa.
