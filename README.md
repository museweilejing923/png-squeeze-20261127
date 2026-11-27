# png-squeeze-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/museweilejing923/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/museweilejing923/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A program that losslessly squeezes 1280x720 RGBA screenshots into the smallest PNGs it can: it picks the smallest exact colour form (palette / grey / RGB / RGBA, with tRNS), chooses each row's filter, and deflates the winner with zlib level 9 / filtered and a custom optimal-ish DEFLATE (hash-chain LZ77 + lazy matching + length-limited Huffman).

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png` (creating the folders). `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the paths.

---

<sub>Entered on [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
