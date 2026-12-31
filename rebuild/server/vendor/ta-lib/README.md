# TA-Lib and Smart Money Concepts in Trellis

From **Build your own**, choose **Strategy bot**, then **Build entry rules**.
In **Strategy builder**, choose a group labelled **TA-Lib** or **Smart Money
Concepts** in the Indicator field. Add a timeframe and condition, check it on
the pair or test it on past prices. Save the strategy and use **Make a bot with
it** to open Build your own with the strategy selected. The bot still needs an
account and the usual setup before it starts. All three evaluation paths read
closed candles through the same strategy evaluator.

## TA-Lib coverage

Trellis includes 277 separate rule outputs from 226 functions in TA-Lib 0.8.4,
including all 61 TA-Lib candlestick detectors. These use the original TA-Lib
implementation, with each usable output available independently. For example,
the MACD line, its signal line and its histogram can each be used in a rule.
A single price-series input reads the current pair's close. An OHLCV function
reads the relevant fields of those candles. Missing required volume, a gap in
the input or insufficient history can leave a result unavailable.

Use the named setting choices where offered. Positive and negative signed
pattern readings have the meanings shown beside the indicator. A colour-coded
pattern uses sign to describe the candle colour.

Trellis retains its existing indicator IDs and calculations. This includes
native readings that resemble TA-Lib indicators and whose thresholds or seeding
may differ. TA-Lib's catalogue is kept separate so existing strategies continue
to read the same series.

- TA-Lib functions with multiple arbitrary inputs or unsupported feed fields
  are excluded: ADD, BETA, CORREL, DIV, MAVP, MULT, SUB and VWMA.
- Upstream path-dependent functions are excluded from this catalogue because
  their values can depend indefinitely on the first candle loaded: AD, ASI,
  CUMSUM, NVI, OBV, PVI, PVT, SAR, SAREXT, SUPERTREND, VWAP, WAD and ZIGZAG.
- Absolute array indices are excluded. This removes the only outputs of
  MAXINDEX, MININDEX and MINMAXINDEX. For any function with chart display
  shifts, a rule reads the value on the candle that computed it.
- The complete included set is in [catalogue.json](catalogue.json).
  TA-Lib periods exposed by Trellis are bounded to what its candle loader can
  reasonably warm up. Recursive indicators can retain a small dependency on
  starting history, as the original implementation does.

## Smart Money Concepts

Trellis implements its own ten candle-based detections. Their settings and
definitions appear in the Indicators screen. These use the selected timeframe.

| Reading | When it becomes available |
| --- | --- |
| Confirmed swing | The right-hand window has closed around a strict pivot |
| Break of structure (BOS) | First close through a confirmed swing, in the last break's direction or with no recent direction |
| Change of character (CHoCH) | First close through a confirmed swing in the opposite direction to the previous recent break |
| Swing liquidity sweep | First wick through a swing that closes back inside |
| Equal highs or lows | A second confirmed pivot within the chosen tolerance |
| Equal-level liquidity sweep | First wick through the outer edge of that pair with a close back inside |
| Fair value gap | Third candle closes with a gap between the outer wicks in the second candle's direction |
| Fair value gap fill | The first wick to reach the far edge of the most recent gap on either side |
| Order block confirmed | A structure break confirms the most recent opposite-coloured candle in its lookback window |
| Order block retest | First price overlap with that block, provided the close has not invalidated it |

An event returns 1 for bullish, −1 for bearish or 0 when neither fires.
**Fair value gap is above 0** looks for a new bullish gap. Detections are
recorded as they become known. Levels expire and gaps in the input reset state.
An ambiguous candle with opposite events produces no directional event.

## Runtime, source and reproduction

The `ta-lib.wasm` asset runs locally under the server's Node 22+ WebAssembly
and WASI runtime. The runtime receives no filesystem preopens or environment
variables. The bridge and catalogue generator are in
[scripts/ta-lib](../../../../scripts/ta-lib/).

| Source | SHA-256 of official release archive |
| --- | --- |
| [TA-Lib 0.8.4 source](https://github.com/TA-Lib/ta-lib/releases/tag/v0.8.4) | `e8f8f5a61e6b0981d2314485d5151660735828ba461fbd7ebced1d1312edcae3` |
| [WASI SDK 35.0, x86_64 Linux](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-35) | `92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72` |

Verify and unpack the official archives, then run:

```sh
bash scripts/ta-lib/build.sh /path/to/ta-lib-0.8.4 /path/to/wasi-sdk-35.0-x86_64-linux /tmp/trellis-ta-lib
cmp /tmp/trellis-ta-lib/ta-lib.wasm rebuild/server/vendor/ta-lib/ta-lib.wasm
cmp /tmp/trellis-ta-lib/catalogue.json rebuild/server/vendor/ta-lib/catalogue.json
node rebuild/server/test/run.mjs ta-smc
```

Expected SHA-256 values in the current pin:

- `ta-lib.wasm` `0002e60c855e5fdb7fe30d62ba17672aebdc4b3cbd7d7cfd3de9e5b1a0e9f611`
- `catalogue.json` `0842db1801dd95c502bbd6c0471d2982e3d0484be0dd6b02a5e10b0906a00d4e`

TA-Lib is BSD-3-Clause. WASI SDK 35 pins wasi-libc at
`1b72a152edb329d7b8400d03d5db85ede3dd13ac` and LLVM at
`5b10d2d74929eae78912771222c9855af97496f4`. The linked components retain
their upstream licence texts in this directory. The Trellis bridge and
SMC implementation are MIT. The SDK's linked dlmalloc is by Doug Lea and
is available under [CC0](https://creativecommons.org/publicdomain/zero/1.0/).
