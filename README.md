# Noiser

Removes clicks and pops from vinyl recordings. It is a single web page that runs
entirely in your browser: no install, and your audio is never uploaded.

## Using it

1. In Logic Pro, bounce the recording as **WAV or AIFF** (PCM; any bit depth and
   sample rate). CAF also works. MP3 and AAC do not.
2. Open **https://virtue3.github.io/noiser/** in Chrome, Safari, Edge or Firefox.
3. Drop the bounced file on the page.
4. Press play and switch between **Original**, **Cleaned** and **Removed only**
   (keys `1` `2` `3`, space to play/pause, click the waveform to jump).
5. Adjust **Sensitivity** until the clicks are gone but *Removed only* still
   contains nothing musical. You can listen straight away; you don't have to
   wait for the analysis to finish.
6. **Download cleaned file** and drag it back into Logic.

The page only delivers the program; the audio is processed in your browser
and never leaves your computer. It is one self-contained file, so
to use it offline just save the page (or grab `docs/index.html` from this
repository) and double-click it.

The download is the original file with only the repaired samples replaced
(typically well under 0.1% of them). Same format, same header and metadata, and
every other sample is bit-for-bit identical, so nothing is re-encoded, dithered
or level-shifted.

### The two controls

- **Sensitivity** (default 5). Higher finds quieter ticks, but past a point it
  starts treating sharp musical detail as clicks. *Removed only* is the check.
- **Longest click to repair** (default 3 ms). Anything longer is assumed to be
  music and left alone. Raise it for big pops; lower it if drum hits or
  consonants sound softened.

## How it works

- **Detect.** A short linear-prediction model is fitted to each ~45 ms block.
  Music is predictable from its recent past and a click is not, so clicks stand
  out in the prediction error. A sample is flagged when its error exceeds a
  multiple of the local noise level, where "local noise" also accounts for
  what is about to happen (so drum hits are not flagged) and for the regular
  pulses of voice, brass and synths (which otherwise look just like clicks).
- **Stereo help.** Groove damage is mostly vertical, which shows up in L minus R,
  where the music is much quieter. A click seen there is accepted at a lower
  threshold. On a mono record played with a stereo cartridge this helps a lot.
- **Repair.** Flagged samples are thrown away and re-synthesised from the clean
  audio on both sides by least-squares autoregressive interpolation.

## Limits

- Tuned and tested on synthetic recordings with known click positions, not yet
  on real vinyl transfers. Expect to nudge the sensitivity per record.
- Clicks and pops only. It does not treat continuous crackle, hiss, rumble, or
  the low thump that can follow a very large pop.
- Clicks buried in loud passages are often left alone; they are mostly masked.
- A 25-minute side takes about 20 s at 44.1 kHz and 45 s at 96 kHz (on the
  machine it was built on). Memory use stays small regardless of file length.
- Tested in Chrome on Windows. Safari and Firefox use only standard features
  but have not been tried.

## Development

Needs Node 22+. No dependencies.

    npm run build   # src/ -> docs/index.html (one self-contained file)
    npm test        # detector, file formats, then the real page in headless Chrome
    npm run eval    # detection/false-alarm table at several sensitivities

| File | Role |
| --- | --- |
| `src/dsp.js` | Detection and repair |
| `src/codec.js` | Finds and reads/writes PCM in WAV, AIFF, CAF |
| `src/pipeline.js` | Streams a whole file through in bounded memory; preview segments |
| `src/worker.js` | Runs the pipeline off the main thread |
| `src/app.js`, `src/index.html` | The page |
| `test/synth.js` | Synthetic music and clicks used by the tests |

GitHub Pages serves the `docs/` folder of `main`, so `docs/index.html` is
committed: run `npm run build` (or `npm test`, which builds) before committing
a change to `src/`.

`BIGFILE=/path/to/side.wav node test/browser.test.js` pushes a real recording
through the page in headless Chrome and reports timing.
