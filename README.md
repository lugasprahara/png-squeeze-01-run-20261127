# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lugasprahara/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lugasprahara/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

**Squeeze** — a lossless PNG recompressor for 1280×720 RGBA screenshots. For each screenshot it decodes the stored PNG to exact pixels, analyses what the image actually holds, and writes the smallest valid PNG it can build: a palette encoding (colour type 3, in five different entry orderings, one of them chaining colours that sit beside each other in the image) when the image uses at most 256 distinct colours; grey (0), grey+alpha (4), RGB (2) or a tRNS-keyed form when one of those holds every pixel exactly; and RGBA (6) otherwise. Each form's rows are filtered several ways — fixed filters and per-row adaptive choices scored by minimum sum, by byte entropy and by distinct byte pairs, plus a brute-force per-row pass over the leading form — screened with zlib at level 6, and the best candidates are refined at level 9 under several zlib strategies. The smallest finished file wins. Every pixel round-trips exactly, including the colour of fully transparent pixels, and the output uses only the chunks IHDR, PLTE, tRNS, IDAT and IEND at bit depth 8. Node.js standard library only, no network, fully deterministic: two runs over the same set write byte-identical answers.

## Run it

```sh
node main.ts
# reads /input/<id>/image.png, writes /output/<id>/image.png
# (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the two directories)
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=aes5np1n&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
