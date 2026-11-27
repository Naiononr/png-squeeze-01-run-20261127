# png-squeeze — a lossless PNG recompressor

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Naiononr/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Naiononr/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

`main.ts` reads the 8 screenshots of a set from `/input/i001..i008` (1280×720
RGBA, stored as unfiltered stored-block PNGs) and writes each one back to
`/output/<id>/image.png`, losslessly — every pixel and channel bit-exact,
including the RGB of fully transparent pixels — in as few bytes as it can.

## Approach

1. **Decode** the input PNG (any accepted colour type, all five filters) to
   an RGBA plane.
2. **Reduce the colour type** to the smallest form that holds the image
   exactly: a palette (type 3 + tRNS, tried in count and luminance orderings)
   when the image has at most 256 distinct RGBA values; grey (0), grey+alpha
   (4) or grey+tRNS when every pixel is grey; RGB (2) or RGB+tRNS when the
   image is opaque or has a single fully-transparent key colour; otherwise
   RGBA (6). Reductions always key on the full RGBA value, so transparent
   pixels keep their colour.
3. **Screen filters**: each form is filtered several ways — fixed filters
   0/1/2/4, per-row minimum-signed-sum, and per-row fewest-distinct-byte-pairs —
   and every variant is weighed by a full zlib level-6 run plus its PLTE/tRNS
   chunk bytes. The winning form's two best variants, plus a brute-force
   per-row variant on smaller high-entropy planes (each row's five trials
   deflated against the previous 32 KiB as dictionary), are recompressed at
   zlib level 9 (default and Z_FILTERED strategies).
4. **Custom deflate**: the best filtered data also goes through a built-in
   deflater — hash-chain LZ77 with lazy matching and a long chain (4096, or
   8192 on smaller planes; a good-match rule cuts the search once a 64+ match
   is in hand), optimal length-limited Huffman codes (package-merge), emitted
   as one dynamic block and as ~64/128/256 KiB block splits. The smallest
   stream of all candidates wins. The custom deflater runs under a
   deterministic work budget counted in input bytes — never in time — so the
   two grader runs are byte-identical.
5. **Emit** exactly the chunks IHDR, PLTE (type 3), tRNS, IDAT, IEND with
   correct CRCs, the IDAT holding a single zlib stream.

Pure Node 22 standard library; erasable TypeScript syntax only; no installs,
no network, no clock or randomness.

## Run

```sh
node main.ts                                  # reads /input, writes /output
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
