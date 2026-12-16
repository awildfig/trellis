// PROSE REWRITTEN: see rebuild/NOTICE.md. tools/gen_domain_ts.py refuses to
// overwrite this file without --allow-prose-overwrite, because regenerating it
// from the reference would restore the original vendor's sentences.
/**
 * The indicator catalogue.
 *
 * Served by GET /api/strategy/indicators: identifiers, parameter names, ranges,
 * defaults, units, and a short explanation shown beside each entry.
 *
 * The structure is interface. It was transcribed from the shipped product on
 * purpose, because a compatible rebuild has to answer with the same keys, the
 * same defaults and the same catalogue order.
 *
 * The prose in the edu blocks is not interface and is not the shipped product's
 * writing. It was rewritten from scratch for this rebuild, from the definitions
 * themselves, in the file's own words (see rebuild/NOTICE.md).
 *
 * Typed loosely on purpose: the payload has to match, and a strict interface
 * invented before the last entry is read would be a guess.
 */

export const timeframes = ["1m", "3m", "5m", "15m", "30m", "1h", "4h", "1d"] as const;

export const indicators = [
  {
    "id": "rsi",
    "name": "RSI",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 30,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "Average gain measured against average loss over the window, rescaled to run between 0 and 100.",
      "settings": "Length 14 suits most intraday work; shorter lengths react sooner and repeat more often, longer lengths suit higher timeframes.",
      "use": "Reach for it when you want a bounded oscillator to judge stretched conditions in a market that is not trending hard.",
      "caveats": "A sustained trend can hold it beyond an extreme for a long stretch, so the extreme alone is not a reason to trade against the move.",
      "pairs": "ADX to judge whether ranging conditions really hold, plus a moving-average distance row as a trend filter."
    },
    "liq": false
  },
  {
    "id": "stoch_k",
    "name": "Stochastic %K",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 20,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "smooth",
        "label": "Smooth",
        "def": 3,
        "min": 1,
        "max": 20,
        "int": true
      }
    ],
    "edu": {
      "what": "Where the close sits between the highest high and the lowest low of the window, scaled from 0 to 100.",
      "settings": "Length 14 with smoothing 3 is a balanced start; the smoothing removes single-bar spikes at the cost of a bar or two of delay.",
      "use": "Useful for timing entries inside a range or a pullback, particularly a cross back above the lower threshold.",
      "caveats": "The high-low span shrinks in a quiet market, which makes the reading jumpy, and a low reading in a downtrend only describes the downtrend.",
      "pairs": "Bollinger %B for a second view of the same range, and a trend filter so crosses are only taken with the larger move."
    },
    "liq": false
  },
  {
    "id": "stoch_d",
    "name": "Stochastic %D",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 20,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "smooth",
        "label": "Smooth",
        "def": 3,
        "min": 1,
        "max": 20,
        "int": true
      },
      {
        "key": "dLen",
        "label": "%D length",
        "def": 3,
        "min": 1,
        "max": 20,
        "int": true
      }
    ],
    "edu": {
      "what": "The moving average of %K, so the same range position with a few bars of noise smoothed out.",
      "settings": "%D length 3 over the smoothed %K gives the slow setting in common use; raise it if you want fewer crossings.",
      "use": "Reach for it when %K is too restless and you want the slower line to confirm that a turn out of an extreme actually held.",
      "caveats": "Each extra smoothing step adds delay, so a reversal that fails quickly will look confirmed well after the fact.",
      "pairs": "Run %K as the trigger and %D as its confirmation rather than reading them as two separate signals."
    },
    "liq": false
  },
  {
    "id": "stoch_rsi",
    "name": "Stochastic RSI",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 20,
    "params": [
      {
        "key": "rsiLen",
        "label": "RSI length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "len",
        "label": "Stoch length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "A stochastic calculation applied to the RSI series instead of price, so it swings between its own extremes very quickly.",
      "settings": "14 for both the RSI length and the stochastic length is standard; raising either slows it noticeably.",
      "use": "A timing layer inside an established trend, where you wait for the reset and act on the turn back out of it.",
      "caveats": "It reaches an extreme constantly, so most of its readings carry no information and it should never set direction.",
      "pairs": "A slow trend definition such as an EMA cross or SuperTrend, which decides which resets are worth acting on."
    },
    "liq": false
  },
  {
    "id": "macd_hist",
    "name": "MACD histogram",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 12,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 26,
        "min": 3,
        "max": 200,
        "int": true
      },
      {
        "key": "signal",
        "label": "Signal",
        "def": 9,
        "min": 1,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "How far the MACD line stands above or below its signal line, which reports whether momentum is building or fading.",
      "settings": "12/26/9 is the usual starting point; shorten all three for lower timeframes and lengthen them for daily charts.",
      "use": "Confirms that a move still has momentum behind it, and warns that a leg is tiring before price turns.",
      "caveats": "It is a lagging construction by definition, and in a sideways market the bars change sign without meaning anything.",
      "pairs": "ADX to skip the sideways stretches, and RSI divergence when you want warning before the histogram turns."
    },
    "liq": false
  },
  {
    "id": "cci",
    "name": "CCI",
    "cat": "momentum",
    "unit": "",
    "defThreshold": -100,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "Price minus its typical-price average, divided by the mean absolute deviation, so the result has no upper or lower bound.",
      "settings": "Length 20 is conventional; readings within about 100 either side of zero are ordinary and beyond 200 are unusual.",
      "use": "Mean reversion when the market is ranging, and breakout confirmation when it pushes past 100 in the direction of the trend.",
      "caveats": "Being unbounded, it can keep extending through a cascade while the reading stays extreme, so it cannot time a reversal alone.",
      "pairs": "Liquidation volume when fading a flush, and ATR for position sizing."
    },
    "liq": false
  },
  {
    "id": "willr",
    "name": "Williams %R",
    "cat": "momentum",
    "unit": "",
    "defThreshold": -80,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "How far the close sits below the window's highest high, expressed as a negative percentage between -100 and 0.",
      "settings": "Length 14 is standard, and 10 or less suits faster intraday fades.",
      "use": "A cross up out of the lower threshold times dip buys, and a cross down out of the upper one times fades of a rally.",
      "caveats": "It carries the same information as the stochastic, so running both double counts a single signal.",
      "pairs": "A volume measure to confirm the move was climactic, plus a trend filter."
    },
    "liq": false
  },
  {
    "id": "uo",
    "name": "Ultimate Oscillator",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 30,
    "params": [
      {
        "key": "a",
        "label": "Fast",
        "def": 7,
        "min": 2,
        "max": 50,
        "int": true
      },
      {
        "key": "b",
        "label": "Mid",
        "def": 14,
        "min": 3,
        "max": 100,
        "int": true
      },
      {
        "key": "d",
        "label": "Slow",
        "def": 28,
        "min": 4,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "A weighted blend of buying pressure across three lookback lengths, presented as one figure between 0 and 100.",
      "settings": "7/14/28 with the weights favouring the shortest length is the usual arrangement, and the lengths are kept in ascending order.",
      "use": "Useful when one momentum reading should span several horizons without the churn of a single fast length.",
      "caveats": "Mixing several lengths together makes it late to acknowledge a reversal, so an exit based on it alone arrives late.",
      "pairs": "A faster trigger such as Stochastic RSI, once the blended reading agrees with your direction."
    },
    "liq": false
  },
  {
    "id": "roc",
    "name": "Rate of Change",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 10,
        "min": 1,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage change in the close over the window, with no smoothing and no bounds.",
      "settings": "Length 10 is a reasonable default; long lengths turn it into a regime measure rather than a signal.",
      "use": "A regime filter, for example only taking longs while the reading is positive, or a crude spike detector at short lengths.",
      "caveats": "It is unsmoothed, so one large bar moves it sharply, and an old spike dropping out of the window moves it just as hard.",
      "pairs": "ADX or a moving-average distance row, to separate a fast trend from a fast unwind."
    },
    "liq": false
  },
  {
    "id": "di_diff",
    "name": "DI+ − DI− spread",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The difference between the positive and negative directional movement averages, which says which side is doing the pushing.",
      "settings": "Length 14 matches a conventional ADX row, and the two are normally kept at the same length.",
      "use": "Choosing a side once a trend is established, particularly when the spread crosses zero while ADX is rising.",
      "caveats": "On its own it is noisy whenever the market is not trending, because the spread changes sign readily.",
      "pairs": "ADX, which supplies the permission the spread lacks, and a volatility row for the range conditions in between."
    },
    "liq": false
  },
  {
    "id": "adx",
    "name": "ADX",
    "cat": "trend",
    "unit": "",
    "defThreshold": 25,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The strength of directional movement over the window, with no regard for which direction that is.",
      "settings": "Length 14 is usual. Values below roughly 20 mean chop, 25 and above mean a trend, and 40 and above a strong one.",
      "use": "A filter rather than a signal: restrict reversion rules to quiet conditions and breakout rules to a rising reading.",
      "caveats": "It confirms trends after the fact, and a falling reading means cooling rather than reversal.",
      "pairs": "Almost every other row, since it decides which of them are worth trusting in the current conditions."
    },
    "liq": false
  },
  {
    "id": "ema_dist",
    "name": "Price vs EMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 50,
        "min": 2,
        "max": 400,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage gap between the close and an exponential moving average of the same series.",
      "settings": "Lengths 20, 50 and 200 cover fast, working and regime uses, and the short ones suit intraday charts.",
      "use": "Two jobs: a regime filter that requires a positive value, and a stretch fade when the gap grows unusually wide.",
      "caveats": "In a flat market price crosses the line repeatedly, so a threshold on the size of the gap matters more than the cross itself.",
      "pairs": "ADX to discount crosses during chop, and liquidation volume for stretch fades."
    },
    "liq": false
  },
  {
    "id": "sma_dist",
    "name": "Price vs SMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 50,
        "min": 2,
        "max": 400,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage gap between the close and a simple moving average, which turns more slowly than the exponential version.",
      "settings": "The 200 length on daily candles is the widely watched regime line; shorter lengths suit faster work.",
      "use": "The higher-timeframe regime row, while faster rows handle the timing.",
      "caveats": "It is the slowest of the averages to turn, so it lags most at reversals.",
      "pairs": "A faster exponential average row for timing inside the regime it defines."
    },
    "liq": false
  },
  {
    "id": "wma_dist",
    "name": "Price vs WMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 2,
        "max": 400,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and a weighted moving average, where the most recent bars carry the most weight.",
      "settings": "Length 20 is typical, and the weighting puts it between an exponential and a simple average in responsiveness.",
      "use": "Pullback entries in a trend where price never quite reaches a slower average.",
      "caveats": "Because it tracks price closely it crosses zero often, so a threshold works better than a bare cross.",
      "pairs": "A slower average row as the regime, since the cross condition alone passes far too much noise here."
    },
    "liq": false
  },
  {
    "id": "vwma_dist",
    "name": "Price vs VWMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 2,
        "max": 400,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and a volume-weighted moving average, which tracks where volume actually traded.",
      "settings": "Length 20 is standard. The reading separates from a plain average exactly when volume is one-sided, and that gap is the interesting part.",
      "use": "A trend anchor, where a stretch is a reversion candidate once volume has been lopsided.",
      "caveats": "On thin pairs a few quiet bars make it jump, so check the volume context before acting.",
      "pairs": "Volume spike, since the two together separate accumulation from a blow-off."
    },
    "liq": false
  },
  {
    "id": "vwap_dist",
    "name": "Price vs rolling VWAP",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Window",
        "def": 96,
        "min": 10,
        "max": 2000,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and the average price of recent bars, weighted by the volume in each.",
      "settings": "Length 96 on 15-minute bars covers roughly a day; choose a window that matches the session you trade.",
      "use": "Reversion after a stretch from the average, and reclaim entries when price crosses back through it.",
      "caveats": "This is a rolling calculation rather than a session-anchored one, so it will not match an exchange's session VWAP exactly.",
      "pairs": "CCI or RSI to judge the stretch itself, and liquidation prints for the flush."
    },
    "liq": false
  },
  {
    "id": "ema_cross",
    "name": "EMA fast vs slow",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 9,
        "min": 2,
        "max": 200,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 21,
        "min": 3,
        "max": 400,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage gap between a fast and a slow exponential average, whose sign says which of the two is on top.",
      "settings": "9/21 suits intraday work and 50/200 suits slow regime work; the fast length stays below the slow one.",
      "use": "A trend regime row, where a widening gap is confirmation and a narrowing one is a reason to tighten.",
      "caveats": "Crosses arrive after the turn and repeat in a range, which is why this is often the first rule anyone writes and the first one to disappoint.",
      "pairs": "ADX to skip crosses during chop, and a volume row for conviction."
    },
    "liq": false
  },
  {
    "id": "supertrend_dist",
    "name": "Price vs SuperTrend",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "ATR length",
        "def": 10,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "mult",
        "label": "Multiplier",
        "def": 3,
        "min": 1,
        "max": 10,
        "int": false
      }
    ],
    "edu": {
      "what": "The gap between price and the SuperTrend line, whose sign defines the current regime.",
      "settings": "Length 10 with a multiplier of 3 is the common arrangement; raise the multiplier on volatile pairs so single wicks do not flip it.",
      "use": "Gives a regime and a stop level in one row, which some traders use with nothing else but a filter.",
      "caveats": "It flips repeatedly in a sideways market, which is the well-known weakness of the construction.",
      "pairs": "ADX above 20 as a restriction, and liquidation volume when a flip lands on a heavy day."
    },
    "liq": false
  },
  {
    "id": "psar_dist",
    "name": "Price vs Parabolic SAR",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "step",
        "label": "Step",
        "def": 0.02,
        "min": 0.001,
        "max": 0.2,
        "int": false
      },
      {
        "key": "max",
        "label": "Max step",
        "def": 0.2,
        "min": 0.01,
        "max": 0.5,
        "int": false
      }
    ],
    "edu": {
      "what": "The gap between price and the parabolic stop and reverse dots, which accelerate as a trend matures.",
      "settings": "A step of 0.02 with a maximum of 0.2 is conventional; a larger step trails tighter and flips sooner.",
      "use": "Mainly a trailing exit and a late-trend warning, since a shrinking gap shows the trail catching up.",
      "caveats": "In a range it flips every few bars, so it belongs only in trending conditions.",
      "pairs": "An ADX filter above 25 before a flip is trusted."
    },
    "liq": false
  },
  {
    "id": "aroon_diff",
    "name": "Aroon up − down",
    "cat": "trend",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 25,
        "min": 2,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "How recently the window's high and low were set, expressed as a difference running from -100 to 100.",
      "settings": "Length 25 is standard. What matters is how recently an extreme was set, not how large it was.",
      "use": "Flags a new trend early, because a single fresh extreme moves it at once.",
      "caveats": "That responsiveness produces false starts off one-bar spikes.",
      "pairs": "A MACD histogram turning in the same direction, as confirmation."
    },
    "liq": false
  },
  {
    "id": "bb_pctb",
    "name": "Bollinger %B",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "mult",
        "label": "Std devs",
        "def": 2,
        "min": 0.5,
        "max": 5,
        "int": false
      }
    ],
    "edu": {
      "what": "Where the close sits between the Bollinger bands, with 0 at the lower band and 1 at the upper.",
      "settings": "Length 20 with 2 deviations is the usual pair, and the same settings should be used wherever the bands are referenced.",
      "use": "Readings outside the 0 to 1 range are the event: fade them in a range, or ride them through a squeeze release.",
      "caveats": "Fading and riding are opposite trades, so decide which regime you are in before acting on the value.",
      "pairs": "Bollinger bandwidth for the regime, and RSI to confirm a fade."
    },
    "liq": false
  },
  {
    "id": "bb_width",
    "name": "Bollinger bandwidth",
    "cat": "volatility",
    "unit": "%",
    "defThreshold": 4,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "mult",
        "label": "Std devs",
        "def": 2,
        "min": 0.5,
        "max": 5,
        "int": false
      }
    ],
    "edu": {
      "what": "The width of the Bollinger bands as a percentage of price, which is a direct read on recent volatility.",
      "settings": "20/2 is standard. Compare the reading with the same pair's own history rather than with a fixed number.",
      "use": "Squeeze detection before expansion, and the reverse: an unusually wide reading arms mean reversion instead.",
      "caveats": "Direction is not in the reading, only the tightness of the recent series.",
      "pairs": "Bollinger %B or a directional spread once the squeeze releases."
    },
    "liq": false
  },
  {
    "id": "atr_pct",
    "name": "ATR %",
    "cat": "volatility",
    "unit": "%",
    "defThreshold": 1,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The average true range as a percentage of price, so volatility is comparable between pairs.",
      "settings": "Length 14, smoothed the Wilder way, matches most charting software.",
      "use": "Entry gating, either refusing a market that is too hot or requiring a floor so a target is reachable.",
      "caveats": "It has no direction and cools slowly after a volatility spike.",
      "pairs": "Grid spacing sanity checks, and liquidation counts when volatility and forced selling rise together."
    },
    "liq": false
  },
  {
    "id": "vol_spike",
    "name": "Volume spike",
    "cat": "volume",
    "unit": "×",
    "defThreshold": 3,
    "params": [
      {
        "key": "len",
        "label": "Average window",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "Volume on the current bar divided by its recent average, so the result is comparable across pairs.",
      "settings": "A 20-bar average works well; read the multiple rather than the absolute figure.",
      "use": "A conviction filter on breakouts, and exhaustion evidence when the multiple is very large into an extreme.",
      "caveats": "Spikes cluster around funding times and news, and a spike on its own says nothing about direction.",
      "pairs": "Candle patterns, since a reversal bar on heavy volume reads very differently from the same bar on average volume."
    },
    "liq": false
  },
  {
    "id": "obv_slope",
    "name": "OBV net flow",
    "cat": "volume",
    "unit": "bars",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Window",
        "def": 20,
        "min": 2,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "How much on-balance volume has changed across the window, measured in bars of typical turnover.",
      "settings": "Length 20 is standard, and the result reads as a number of average bars of net buying or selling pressure.",
      "use": "Divergence work, where price is flat while the flow climbs, or the reverse.",
      "caveats": "Perpetual volume carries liquidation and wash flow, so it is cleaner on major pairs than on small ones.",
      "pairs": "A volume-weighted average distance row, since flat price with rising flow above that anchor is a loaded setup."
    },
    "liq": false
  },
  {
    "id": "mfi",
    "name": "Money Flow Index",
    "cat": "volume",
    "unit": "",
    "defThreshold": 20,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "A momentum oscillator over the window that weights each bar by its money flow instead of treating every bar alike.",
      "settings": "Length 14 is standard, and the extremes are usually set at 80 and 20 rather than 70 and 30.",
      "use": "The same trades you would take with RSI, when the extreme should have been paid for in real turnover.",
      "caveats": "It holds an extreme through a trend just as RSI does, and it inherits the volume quirks of perpetual markets.",
      "pairs": "Use it instead of RSI rather than alongside, since the two answer the same question."
    },
    "liq": false
  },
  {
    "id": "engulfing",
    "name": "Engulfing candle",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "A bar whose body spans the previous bar's body in the opposite direction, reported as 1, -1 or 0.",
      "settings": "No parameters; compare the value with zero, positive for bullish and negative for bearish.",
      "use": "Times a reversal at a level that another part of your rules has already identified.",
      "caveats": "On a fast timeframe the pattern appears constantly, so it only carries weight at a level or after an extreme.",
      "pairs": "Volume spike for conviction, and a momentum row for context."
    },
    "liq": false
  },
  {
    "id": "pinbar",
    "name": "Pin bar",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "A bar with a long wick and a small body, reported as 1 when the low was rejected and -1 when the high was.",
      "settings": "Fixed definition: the wick must be at least 60 percent of the range and the body small.",
      "use": "The plainest rejection read in the library, and the natural companion to a liquidation flush.",
      "caveats": "A rejection bar in the middle of nowhere is noise; the location and the volume decide whether it means anything.",
      "pairs": "Liquidation volume and an extreme CCI reading, which together describe a flush that failed."
    },
    "liq": false
  },
  {
    "id": "inside_bar",
    "name": "Inside bar",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "The current bar's range sits entirely inside the previous bar's range, reported as 1 or 0.",
      "settings": "No parameters. Several in a row mark a tighter coil.",
      "use": "Arms a continuation entry once price breaks the surrounding bar in the direction of the trend.",
      "caveats": "It supplies timing rather than direction; the break is the signal.",
      "pairs": "Bollinger bandwidth to confirm the compression, and a directional spread for the break."
    },
    "liq": false
  },
  {
    "id": "cmo",
    "name": "Chande Momentum",
    "cat": "momentum",
    "unit": "",
    "defThreshold": -50,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "Net momentum as a percentage of total movement, so the result runs from -100 to 100 with nothing smoothed inside.",
      "settings": "Length 14 is standard, with plus or minus 50 as the working extremes.",
      "use": "Works like RSI but is symmetric about zero, which makes a zero cross usable as a small trend signal.",
      "caveats": "It is noisier than RSI because nothing inside it is smoothed.",
      "pairs": "Use it instead of RSI when the zero cross matters, never both."
    },
    "liq": false
  },
  {
    "id": "trix",
    "name": "TRIX",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 9,
        "min": 2,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "The one-bar percentage change of a triple-smoothed exponential average.",
      "settings": "Length 9 is usual, and the triple smoothing makes it behave like a much longer average.",
      "use": "A slow confirmation that a trend has turned, firing rarely and usually on the right side.",
      "caveats": "Heavy smoothing guarantees delay, so it should never be asked to time an entry.",
      "pairs": "A fast trigger once the direction is agreed."
    },
    "liq": false
  },
  {
    "id": "ao",
    "name": "Awesome Oscillator",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "The difference between a 5-bar and a 34-bar simple average of the bar midpoint, in price units.",
      "settings": "The 5 and 34 lengths are fixed by the construction.",
      "use": "A zero cross gives direction, and the twin-peak pattern around the zero line gives the reversal read.",
      "caveats": "Values are in price units, so a threshold that works on one pair means nothing on another; prefer the zero cross.",
      "pairs": "The accelerator oscillator, which is built from it."
    },
    "liq": false
  },
  {
    "id": "ac",
    "name": "Accelerator Oscillator",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "The awesome oscillator minus its own short average, so it reports the change in momentum rather than momentum itself.",
      "settings": "Fixed by construction, with no parameters.",
      "use": "An early warning row: a shift against your position while the oscillator still agrees is a reason to reduce risk.",
      "caveats": "It changes sign often and belongs only in a confirmation role.",
      "pairs": "The awesome oscillator, since the two are designed to be read together."
    },
    "liq": false
  },
  {
    "id": "ppo",
    "name": "PPO",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 12,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 26,
        "min": 3,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The MACD spread expressed as a percentage of price, so it stays comparable across pairs with very different prices.",
      "settings": "12/26 matches the MACD lengths, and the percentage framing is the point.",
      "use": "Where a threshold has to mean the same thing on several pairs, which raw MACD cannot do.",
      "caveats": "It lags in the same way MACD does.",
      "pairs": "ADX as a filter, and prefer it to the MACD histogram when cross-pair thresholds matter."
    },
    "liq": false
  },
  {
    "id": "force_index",
    "name": "Force Index",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Smoothing",
        "def": 13,
        "min": 1,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The bar's price change multiplied by its volume and smoothed, which weights moves by the volume behind them.",
      "settings": "Length 13 is conventional, and 2 gives a raw thrust reading instead.",
      "use": "A zero cross confirms that a move is being paid for, and a divergence warns that it is not.",
      "caveats": "The units are huge and pair-specific, so only the sign and the cross travel between pairs.",
      "pairs": "An exponential average distance row, following Elder's own three-part structure."
    },
    "liq": false
  },
  {
    "id": "dpo",
    "name": "Detrended Price Osc",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "Price with a centred average subtracted, which removes the trend and leaves the cycle position around zero.",
      "settings": "Length 20 is common; set it near the cycle length you are trading.",
      "use": "Cycle timing in a range, buying troughs and fading crests.",
      "caveats": "It is blind to trend on purpose, so it must never set direction.",
      "pairs": "An ADX filter below 20, since cycles are only worth trading when there is no trend."
    },
    "liq": false
  },
  {
    "id": "elder_bull",
    "name": "Elder Ray bull power",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "EMA length",
        "def": 13,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "How far the bar's high reaches above the exponential average, as a percentage of price.",
      "settings": "Length 13 is the conventional value for the Elder Ray pair.",
      "use": "In an uptrend, a dip below zero that turns back up marks the pullback entry.",
      "caveats": "It describes only the bullish half of the picture.",
      "pairs": "The bear power row and a trend filter, which together make the full reading."
    },
    "liq": false
  },
  {
    "id": "elder_bear",
    "name": "Elder Ray bear power",
    "cat": "momentum",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "EMA length",
        "def": 13,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "How far the bar's low undercuts the exponential average, as a percentage of price.",
      "settings": "Length 13 is conventional.",
      "use": "In a downtrend, a pop above zero that rolls over marks the mirror of the bull power entry.",
      "caveats": "It is half of a pair and says nothing on its own about direction.",
      "pairs": "The bull power row and a trend filter."
    },
    "liq": false
  },
  {
    "id": "hma_dist",
    "name": "Price vs Hull MA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 21,
        "min": 4,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and a Hull moving average, which is built to turn quickly without much noise.",
      "settings": "Length 21 is typical; very short lengths make it track price almost exactly.",
      "use": "Trend entries where a plain exponential average is too slow to be useful.",
      "caveats": "Its speed comes with overshoot, so it wobbles in chop much as price does.",
      "pairs": "A slower average row as the regime, with this row as the trigger."
    },
    "liq": false
  },
  {
    "id": "dema_dist",
    "name": "Price vs DEMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 21,
        "min": 2,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and a double exponential average, which is a lag-compensated version of the plain one.",
      "settings": "Length 21 is typical.",
      "use": "A middle setting between a calm average and a fast one, useful for both distance and cross rules.",
      "caveats": "Sharp turns still produce overshoot, though less than the faster alternatives.",
      "pairs": "The triple exponential row for more speed, or the plain exponential for less."
    },
    "liq": false
  },
  {
    "id": "tema_dist",
    "name": "Price vs TEMA",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 21,
        "min": 2,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and a triple exponential average, with more of the lag cancelled than the double version.",
      "settings": "Length 21 is typical.",
      "use": "Fast trend following in clean, directional markets.",
      "caveats": "It overshoots more than anything else in the family, so sideways markets punish it.",
      "pairs": "An ADX filter, which is close to mandatory for this row."
    },
    "liq": false
  },
  {
    "id": "ichimoku_kijun",
    "name": "Price vs Kijun",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "kijunLen",
        "label": "Kijun length",
        "def": 26,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and the Kijun line, which is the midpoint of the window's range rather than an average of closes.",
      "settings": "Length 26 is conventional, matching the standard Ichimoku setting.",
      "use": "The line works as a regime: above it is bullish, and a touch of it inside an established move is a natural add point.",
      "caveats": "When the line is flat it carries no trend information at all.",
      "pairs": "The Tenkan and Kijun spread as the trigger inside that regime."
    },
    "liq": false
  },
  {
    "id": "ichimoku_tk",
    "name": "Tenkan − Kijun spread",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "tenkanLen",
        "label": "Tenkan",
        "def": 9,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "kijunLen",
        "label": "Kijun",
        "def": 26,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The difference between the short and long Ichimoku midpoints, as a percentage of the long one.",
      "settings": "9 and 26 are the conventional pair.",
      "use": "A trend start trigger used inside the regime that the Kijun line defines.",
      "caveats": "Both lines are midpoints, so they ignore where bars closed, which hides a lot of damage inside the bar.",
      "pairs": "Price against the Kijun line as the regime row."
    },
    "liq": false
  },
  {
    "id": "vortex_diff",
    "name": "Vortex VI+ − VI−",
    "cat": "trend",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The difference between the upward and downward vortex measures, which compare range crossings in each direction.",
      "settings": "Length 14 is standard.",
      "use": "A directional signal that often shifts a few bars ahead of a moving-average cross.",
      "caveats": "Near zero it flips readily in a sideways market, like every direction measure of this kind.",
      "pairs": "ADX or the choppiness index as a filter."
    },
    "liq": false
  },
  {
    "id": "keltner_pos",
    "name": "Keltner position",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 1,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "mult",
        "label": "ATR mult",
        "def": 2,
        "min": 0.5,
        "max": 5,
        "int": false
      }
    ],
    "edu": {
      "what": "Where price sits between Keltner bands drawn from an average and an ATR multiple, with 1 at the upper band.",
      "settings": "Length 20 with a 2 ATR multiple is the common arrangement.",
      "use": "Half of the squeeze definition, and a straightforward band touch for fades.",
      "caveats": "ATR bands ignore how tightly closes cluster, so they miss squeezes a deviation band would catch.",
      "pairs": "Bollinger bandwidth, since the relationship between the two defines the squeeze, and a trend row for the break."
    },
    "liq": false
  },
  {
    "id": "keltner_width",
    "name": "Keltner width",
    "cat": "volatility",
    "unit": "%",
    "defThreshold": 4,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "mult",
        "label": "ATR mult",
        "def": 2,
        "min": 0.5,
        "max": 5,
        "int": false
      }
    ],
    "edu": {
      "what": "The width of the Keltner channel as a percentage of price, which reads ATR volatility through a channel.",
      "settings": "Length 20 and a 2 ATR multiple is standard.",
      "use": "A volatility regime row that is steadier than its Bollinger counterpart.",
      "caveats": "It registers a volatility spike more slowly than a deviation-based width.",
      "pairs": "Bollinger bandwidth, since the gap between the two is itself the signal."
    },
    "liq": false
  },
  {
    "id": "donchian_pos",
    "name": "Donchian position",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 95,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "Where the close falls within the window's high-low channel, from 0 at the low to 100 at the high.",
      "settings": "Length 20 is the conventional breakout channel; much longer windows describe major structure.",
      "use": "Breakout rules read values near 95 or 5 as pressing one edge of the range.",
      "caveats": "It is late by construction, since it rewards strength rather than value.",
      "pairs": "Volume spike and a rising ADX, because a breakout without fuel tends to fail."
    },
    "liq": false
  },
  {
    "id": "donchian_width",
    "name": "Donchian width",
    "cat": "volatility",
    "unit": "%",
    "defThreshold": 5,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The window's high-low range as a percentage of price, which is the plainest volatility measure available.",
      "settings": "Length 20 is standard.",
      "use": "A contraction screen, where a narrow channel alongside narrow bands suggests a spring being loaded.",
      "caveats": "One wick can set the width for the whole window.",
      "pairs": "The Donchian position row for the break, once the width says the market is coiled."
    },
    "liq": false
  },
  {
    "id": "stdev_pct",
    "name": "StDev %",
    "cat": "volatility",
    "unit": "%",
    "defThreshold": 2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "Realised volatility stated plainly: the spread of closes over the window, as a percentage of price.",
      "settings": "Length 20 is standard.",
      "use": "Volatility filtering without any band framing, and a useful input to position sizing.",
      "caveats": "It is two-sided and cannot tell an upward storm from a downward one.",
      "pairs": "A direction row, and ATR percentage, since the two disagree in informative ways."
    },
    "liq": false
  },
  {
    "id": "zscore",
    "name": "Price Z-score",
    "cat": "volatility",
    "unit": "σ",
    "defThreshold": -2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The close expressed as a count of standard deviations away from its rolling mean.",
      "settings": "Length 20 is standard; about two deviations is a band touch and three is rare.",
      "use": "Mean reversion with a statistical frame, particularly when it lines up with a liquidation flush.",
      "caveats": "It assumes the mean is meaningful, and after a regime change the reading can stay extreme while price continues in one direction.",
      "pairs": "Liquidation volume, and the choppiness index so you only fade in quiet conditions."
    },
    "liq": false
  },
  {
    "id": "choppiness",
    "name": "Choppiness Index",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 60,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 14,
        "min": 5,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "How much of the window's movement went into net travel rather than sideways noise.",
      "settings": "Length 14 is standard; readings above about 62 suggest chop and below about 38 suggest direction.",
      "use": "The regime picker for a rule set: reversion rules in high readings, breakout rules in low ones.",
      "caveats": "It lags a regime change by roughly half its window.",
      "pairs": "ADX, which answers a similar question and disagrees in the interesting cases."
    },
    "liq": false
  },
  {
    "id": "mass_index",
    "name": "Mass Index",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 27,
    "params": [
      {
        "key": "sum",
        "label": "Sum window",
        "def": 25,
        "min": 10,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "An oscillation of range expansion against range contraction, built from ratios of smoothed ranges.",
      "settings": "The sum length of 25 is conventional, and the usual signal is a bulge above 27 followed by a drop below 26.5.",
      "use": "Direction is not in the reading: a bulge says the range structure behind the current move is failing.",
      "caveats": "It indicates that something is ending and never what begins, so a direction row has to accompany it.",
      "pairs": "A directional spread or a Kijun cross to take the side once the bulge appears."
    },
    "liq": false
  },
  {
    "id": "cmf",
    "name": "Chaikin Money Flow",
    "cat": "volume",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "Volume-weighted close position summed over the window, which shows whether closes are landing near highs or lows.",
      "settings": "Length 20 is standard; readings of about 0.05 are meaningful and 0.25 is strong.",
      "use": "A trend health check, where a rising market with a negative reading is suspect.",
      "caveats": "Bars with large wicks distort it, and wash volume in perpetual markets dilutes it.",
      "pairs": "On-balance volume flow, since agreement between the two is real conviction."
    },
    "liq": false
  },
  {
    "id": "chaikin_osc",
    "name": "Chaikin Oscillator",
    "cat": "volume",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "The difference between two exponential averages of the accumulation and distribution line, so it measures the momentum of money flow.",
      "settings": "The 3 and 10 averages are fixed by the construction.",
      "use": "Catches flow turning before price, both at zero crosses and as a divergence.",
      "caveats": "The units follow the accumulation line, so the sign and the cross travel between pairs and thresholds do not.",
      "pairs": "A structure row such as a Donchian edge, where a flow divergence is worth acting on."
    },
    "liq": false
  },
  {
    "id": "ad_slope",
    "name": "A/D line flow",
    "cat": "volume",
    "unit": "bars",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Window",
        "def": 20,
        "min": 2,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "How much the accumulation and distribution line has changed across the window, measured in bars of typical turnover.",
      "settings": "Length 20 is standard.",
      "use": "Divergence hunting with slightly more nuance than on-balance volume, since partial bars count partially.",
      "caveats": "It inherits every volume caveat that perpetual markets carry.",
      "pairs": "Choose between this and the on-balance flow row rather than running both."
    },
    "liq": false
  },
  {
    "id": "pvo",
    "name": "Volume oscillator (PVO)",
    "cat": "volume",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 12,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 26,
        "min": 3,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage spread between fast and slow averages of volume, so it shows whether turnover is expanding or drying up.",
      "settings": "12/26 mirrors the MACD lengths.",
      "use": "A fuel gauge for breakouts, where a structure break is only taken while the reading is positive.",
      "caveats": "It has no direction, because volume expands on a dump just as readily as on a rally.",
      "pairs": "A Donchian or N-bar high row for the break, plus a candle pattern."
    },
    "liq": false
  },
  {
    "id": "vol_roc",
    "name": "Volume ROC",
    "cat": "volume",
    "unit": "%",
    "defThreshold": 200,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 10,
        "min": 1,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The raw percentage change in volume against the same bar N periods back.",
      "settings": "Length 10 is standard; a reading of a couple of hundred percent is a genuine event.",
      "use": "An event filter that answers only whether something unusual is happening on the pair right now.",
      "caveats": "It is blunt and spiky, and funding times produce artefacts.",
      "pairs": "Volume spike, which is the smoothed version and misses the single-bar events this one catches."
    },
    "liq": false
  },
  {
    "id": "hh_dist",
    "name": "Distance to N-bar high",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Lookback",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The close measured against the highest high of the preceding window, as a percentage.",
      "settings": "Length 20 suits swing structure, and longer windows suit major structure.",
      "use": "A clean breakout condition, since a value crossing above zero means price has cleared the prior high.",
      "caveats": "Breakouts fail often, so this row finds candidates and the rest of your rules qualify them.",
      "pairs": "A volume row for fuel, and the choppiness index to avoid taking them inside a range."
    },
    "liq": false
  },
  {
    "id": "ll_dist",
    "name": "Distance to N-bar low",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Lookback",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The close measured against the lowest low of the preceding window, as a percentage.",
      "settings": "Length 20 is standard.",
      "use": "Breakdown detection, or the inverse: requiring the value to stay positive as a health check on longs.",
      "caveats": "Breakdowns fail as often as breakouts, and stop runs make them look more decisive than they are.",
      "pairs": "Liquidation volume, since a breakdown with a cascade behind it is not yet a buying opportunity."
    },
    "liq": false
  },
  {
    "id": "body_pct",
    "name": "Candle body %",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 1,
    "params": [],
    "edu": {
      "what": "The signed move from open to close on the current bar, as a percentage of price.",
      "settings": "No parameters; the threshold depends on your timeframe, since one percent is large on 15 minutes and ordinary on a day.",
      "use": "Confirms that an entry bar actually committed to a direction.",
      "caveats": "It describes one bar and nothing more.",
      "pairs": "Volume spike, so a large body is matched with large turnover."
    },
    "liq": false
  },
  {
    "id": "consec",
    "name": "Consecutive closes",
    "cat": "pattern",
    "unit": "bars",
    "defThreshold": 3,
    "params": [],
    "edu": {
      "what": "A signed count of consecutive closes in the same direction, capped in both directions.",
      "settings": "No parameters; the value is capped at ten in each direction.",
      "use": "Either an exhaustion read after a long run, or a persistence filter when a run of three suggests real pressure.",
      "caveats": "Those two readings imply opposite trades, so the regime decides and the count does not.",
      "pairs": "The choppiness index, which says whether to fade a run or follow it."
    },
    "liq": false
  },
  {
    "id": "gap_pct",
    "name": "Open gap %",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 0.5,
    "params": [],
    "edu": {
      "what": "The current bar's open against the previous close, as a percentage.",
      "settings": "No parameters. Since crypto trades continuously, a real gap is a violent event rather than an overnight drift.",
      "use": "Dislocation fades, especially where a gap arrives with liquidation prints and a rejection wick.",
      "caveats": "Rare on major pairs, and on an illiquid pair a gap is often just a wide spread print.",
      "pairs": "Liquidation volume and a z-score for the stretch."
    },
    "liq": false
  },
  {
    "id": "tsi",
    "name": "True Strength Index",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "long",
        "label": "Long",
        "def": 25,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "short",
        "label": "Short",
        "def": 13,
        "min": 2,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "A double-smoothed momentum reading between -100 and 100, which combines direction with the quality of the move.",
      "settings": "25 and 13 are the conventional smoothing lengths, and the construction is deliberately slow.",
      "use": "A regime line: above zero favours longs, below zero favours shorts, and a zero cross is rare enough to note.",
      "caveats": "It is too lagging to time anything, so treat it as permission rather than a trigger.",
      "pairs": "A fast trigger that fires inside the regime it defines."
    },
    "liq": false
  },
  {
    "id": "fisher",
    "name": "Fisher Transform",
    "cat": "momentum",
    "unit": "",
    "defThreshold": -1.5,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 9,
        "min": 3,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "A transform that remaps price position within its range onto a sharper scale, so turns appear as peaks rather than soft extremes.",
      "settings": "Length 9 is standard, with plus or minus 1.5 marking a genuine extreme and 2.5 being rare.",
      "use": "Reversal timing, particularly when the line hooks back from beyond an extreme.",
      "caveats": "Sharp does not mean reliable, and against a strong trend it will hook early and often.",
      "pairs": "Liquidation volume for the flush, and the true strength index as a regime filter."
    },
    "liq": false
  },
  {
    "id": "rvi",
    "name": "Relative Vigor Index",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 10,
        "min": 2,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "Where bars close within their own range, smoothed and scaled, so it reports whether buyers or sellers are finishing the work.",
      "settings": "Length 10 is standard.",
      "use": "A conviction check: price climbing while this falls means rallies are being sold into.",
      "caveats": "It is noisy when ranges are tiny and means nothing without trend context.",
      "pairs": "Up-volume share, since both ask who wins the close, and an EMA ribbon for direction."
    },
    "liq": false
  },
  {
    "id": "kst",
    "name": "Know Sure Thing",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "r1",
        "label": "ROC 1",
        "def": 10,
        "min": 2,
        "max": 50,
        "int": true
      },
      {
        "key": "r2",
        "label": "ROC 2",
        "def": 15,
        "min": 2,
        "max": 60,
        "int": true
      },
      {
        "key": "r3",
        "label": "ROC 3",
        "def": 20,
        "min": 2,
        "max": 80,
        "int": true
      },
      {
        "key": "r4",
        "label": "ROC 4",
        "def": 30,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "s",
        "label": "Smooth",
        "def": 10,
        "min": 2,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "A weighted blend of four rate-of-change horizons into one smoothed momentum series.",
      "settings": "10, 15, 20 and 30 with 10-bar smoothing is the daily-chart arrangement; scale the lengths down for intraday use.",
      "use": "Swing regime work on higher timeframes, where a zero cross marks a cycle turn with less churn than a single rate of change.",
      "caveats": "All that smoothing makes it late, so an intraday cross is usually stale by the time it prints.",
      "pairs": "The Coppock curve, since agreement between them is a stronger signal than either alone."
    },
    "liq": false
  },
  {
    "id": "coppock",
    "name": "Coppock Curve",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "wma",
        "label": "WMA",
        "def": 10,
        "min": 2,
        "max": 50,
        "int": true
      },
      {
        "key": "r1",
        "label": "ROC 1",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "r2",
        "label": "ROC 2",
        "def": 11,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "A weighted average of two summed rate-of-change lengths, built to mark long-cycle lows.",
      "settings": "10 with 14 and 11 is the canonical arrangement; on crypto it works best on the higher timeframes.",
      "use": "A move up out of negative territory following a long decline, which is the accumulation read it was designed for.",
      "caveats": "It was designed for bottoms, and its record on the sell side is poor.",
      "pairs": "Liquidation volume, since capitulation prints with a turning curve describe a cycle low."
    },
    "liq": false
  },
  {
    "id": "rsi_ma_diff",
    "name": "RSI vs its MA",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "rsiLen",
        "label": "RSI length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "maLen",
        "label": "MA length",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between RSI and an average of RSI, so it measures the momentum of momentum.",
      "settings": "14 for the RSI and 14 for its average is a reasonable start; a shorter average flips sooner.",
      "use": "Earlier than waiting for an RSI level, since a zero cross taken while RSI is still low marks the start of a turn.",
      "caveats": "Two derivations make it twice as twitchy, so it needs a trend filter around it.",
      "pairs": "The RSI level itself, since one gives the level and the other the turn."
    },
    "liq": false
  },
  {
    "id": "macd_line",
    "name": "MACD line",
    "cat": "momentum",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 12,
        "min": 2,
        "max": 100,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 26,
        "min": 3,
        "max": 200,
        "int": true
      },
      {
        "key": "signal",
        "label": "Signal",
        "def": 9,
        "min": 1,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "The MACD line against zero, which says whether the fast average sits above or below the slow one.",
      "settings": "12/26 is standard. The signal length is carried for the shared shape but does not affect this series.",
      "use": "A clean regime split, with the line above zero meaning the upward structure is intact.",
      "caveats": "It carries no timing information, so pair it with a trigger.",
      "pairs": "The MACD histogram, since a rising line with falling bars flags a tiring move."
    },
    "liq": false
  },
  {
    "id": "linreg_slope",
    "name": "Regression slope",
    "cat": "trend",
    "unit": "%/bar",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "How steeply the best-fit line through the window is rising or falling, as a percentage of price per bar.",
      "settings": "Length 20 is standard, and longer windows give the larger picture.",
      "use": "A quantified trend filter, where a clearly positive slope is required before taking longs.",
      "caveats": "One window gives one answer, so a reversal inside the window reads as flat.",
      "pairs": "The regression distance row, since slope gives direction and distance gives stretch."
    },
    "liq": false
  },
  {
    "id": "linreg_dist",
    "name": "Regression distance",
    "cat": "trend",
    "unit": "%",
    "defThreshold": -2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and its regression line, as a percentage.",
      "settings": "Length 20 is standard; the threshold needs calibrating to the pair's volatility.",
      "use": "Trend-respecting dips, where a stretch below a rising line is the entry rather than a reason to worry.",
      "caveats": "The line is recalculated every bar, so the anchor moves along with the stretch.",
      "pairs": "The regression slope row, so stretches are only faded against an intact slope."
    },
    "liq": false
  },
  {
    "id": "median_dist",
    "name": "Median distance",
    "cat": "trend",
    "unit": "%",
    "defThreshold": -2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "The gap between price and the median close of the window, as a percentage.",
      "settings": "Length 20 is standard.",
      "use": "Reversion that is not dragged around by the very wicks it is trying to fade.",
      "caveats": "A median moves in steps rather than smoothly, so expect small jumps in the reading itself.",
      "pairs": "Liquidation volume, since a flush well below a median that has not moved is the wick worth examining."
    },
    "liq": false
  },
  {
    "id": "ema_slope",
    "name": "EMA slope",
    "cat": "trend",
    "unit": "%",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "EMA length",
        "def": 20,
        "min": 2,
        "max": 200,
        "int": true
      },
      {
        "key": "bars",
        "label": "Over bars",
        "def": 5,
        "min": 1,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "The percentage change of an exponential average over the last N bars, which reports whether the average itself is moving.",
      "settings": "An EMA of 20 measured over 5 bars is the default; a longer average and more bars make the read more strategic.",
      "use": "An anti-chop filter, since there is little point acting on oscillators while the average is flat.",
      "caveats": "The slope turns after price does, so it confirms rather than calls.",
      "pairs": "Any reversion trigger, which should only fire when the slope favours the bounce."
    },
    "liq": false
  },
  {
    "id": "ribbon",
    "name": "EMA ribbon score",
    "cat": "trend",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "A stacking score for a five-length exponential ribbon, running from 100 when perfectly ordered to -100 when inverted.",
      "settings": "The 8, 13, 21, 34 and 55 lengths are fixed; there is nothing to tune but the threshold.",
      "use": "An extreme marks an established trend where pullbacks are tradeable with it, and a score leaving an extreme warns that the trend is unwinding.",
      "caveats": "A score near zero only means transition, and direction has to come from somewhere else.",
      "pairs": "An oscillator reset inside an ordered ribbon, which is the usual continuation entry."
    },
    "liq": false
  },
  {
    "id": "atr_ratio",
    "name": "ATR ratio (fast/slow)",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 1.2,
    "params": [
      {
        "key": "fast",
        "label": "Fast",
        "def": 7,
        "min": 2,
        "max": 50,
        "int": true
      },
      {
        "key": "slow",
        "label": "Slow",
        "def": 28,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "Recent average range against a longer average of the same measure, so a value above 1 means volatility is rising.",
      "settings": "7 and 28 are the defaults, which is a week against a month in bars.",
      "use": "A regime switch, where breakout rules want the reading above about 1.2 and reversion rules want it below 0.9.",
      "caveats": "It measures energy and not direction.",
      "pairs": "The squeeze condition first, then this reading crossing above 1.2 as the release."
    },
    "liq": false
  },
  {
    "id": "squeeze_on",
    "name": "Squeeze (BB in KC)",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "bbLen",
        "label": "BB length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "bbMult",
        "label": "BB mult",
        "def": 2,
        "min": 0.5,
        "max": 5,
        "int": false
      },
      {
        "key": "kcLen",
        "label": "KC length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "kcMult",
        "label": "KC mult",
        "def": 1.5,
        "min": 0.5,
        "max": 5,
        "int": false
      }
    ],
    "edu": {
      "what": "Reports whether the Bollinger bands sit entirely inside the Keltner channel, which means volatility is compressed.",
      "settings": "Bollinger at 20 with 2 deviations against Keltner at 20 with a 1.5 ATR multiple is the standard definition.",
      "use": "While it is on, the market is loading; the cross from on to off is the release, and that is when the break is tradeable.",
      "caveats": "It says when and never which way, and the first release can be a false break.",
      "pairs": "A momentum row for direction at the release, and the ATR ratio to confirm expansion."
    },
    "liq": false
  },
  {
    "id": "stdev_rank",
    "name": "Volatility percentile",
    "cat": "volatility",
    "unit": "",
    "defThreshold": 20,
    "params": [
      {
        "key": "len",
        "label": "Stdev length",
        "def": 20,
        "min": 5,
        "max": 100,
        "int": true
      },
      {
        "key": "rank",
        "label": "Rank window",
        "def": 100,
        "min": 20,
        "max": 500,
        "int": true
      }
    ],
    "edu": {
      "what": "Where current volatility sits within its own recent history, as a percentile.",
      "settings": "A 20-bar deviation ranked over 100 bars is the default.",
      "use": "Low readings suit breakout hunting and high readings suit fades, in units that compare across pairs.",
      "caveats": "Percentiles are relative, so the ninetieth rank on a quiet pair can still describe a small absolute move.",
      "pairs": "The squeeze condition, which measures the same idea with bands, and liquidation pace at the high end."
    },
    "liq": false
  },
  {
    "id": "vol_zscore",
    "name": "Volume z-score",
    "cat": "volume",
    "unit": "",
    "defThreshold": 2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "How far the current bar's turnover lies from its recent average, counted in standard deviations.",
      "settings": "Length 20 is standard, where about 2 marks the top few percent of bars and 3 is climactic.",
      "use": "Confirmation currency: a breakout or a washout on a high reading is worth more than the same event on an ordinary bar.",
      "caveats": "It reads one bar, so a cascade spread across five bars can slip past it.",
      "pairs": "Volume spike, which reads the same event as a ratio, and liquidation volume, which says why the volume printed."
    },
    "liq": false
  },
  {
    "id": "eom",
    "name": "Ease of Movement",
    "cat": "volume",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "len",
        "label": "Smooth",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The distance price travels for each unit of volume, scaled for readability.",
      "settings": "Length 14 is standard; the scale depends on the pair, so the threshold needs calibrating.",
      "use": "A path-of-least-resistance read, where a rising value suggests little resistance above and cheap continuation.",
      "caveats": "Raw values vary widely with price and volume regimes, so absolute thresholds do not travel between pairs.",
      "pairs": "Up-volume share, and Donchian breaks, where travel through a level on little volume is a genuine break."
    },
    "liq": false
  },
  {
    "id": "upvol_share",
    "name": "Up-volume share",
    "cat": "volume",
    "unit": "%",
    "defThreshold": 60,
    "params": [
      {
        "key": "len",
        "label": "Window",
        "def": 14,
        "min": 2,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "The proportion of turnover in the window that came from bars closing above their open.",
      "settings": "Length 14 is standard; 50 is balanced and a reading above 60 shows buying dominating.",
      "use": "Divergence hunting, especially price making lows while the share climbs, which reads as accumulation into the flush.",
      "caveats": "A bar's whole volume takes the colour of its close, so nuance within the bar is lost.",
      "pairs": "The relative vigour index, which asks the same question from closes, and liquidation imbalance for forced versus voluntary flow."
    },
    "liq": false
  },
  {
    "id": "obv_zscore",
    "name": "OBV z-score",
    "cat": "volume",
    "unit": "",
    "defThreshold": 2,
    "params": [
      {
        "key": "len",
        "label": "Length",
        "def": 20,
        "min": 5,
        "max": 200,
        "int": true
      }
    ],
    "edu": {
      "what": "On-balance volume normalised against its own recent distribution, so flow pressure becomes comparable across pairs.",
      "settings": "Length 20 is standard.",
      "use": "Where the raw line's scale means nothing, a reading above 2 marks unusually aggressive accumulation.",
      "caveats": "It inherits the whole-bar colour convention beneath it, which normalising does not fix.",
      "pairs": "Up-volume share, since one is windowed and the other cumulative, and agreement is conviction."
    },
    "liq": false
  },
  {
    "id": "doji",
    "name": "Doji",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "bodyMaxPct",
        "label": "Max body %",
        "def": 10,
        "min": 1,
        "max": 50,
        "int": true
      }
    ],
    "edu": {
      "what": "Reports a bar whose open and close are almost identical, so the bar was fought over and settled nowhere.",
      "settings": "A body of at most 10 percent of the range is the default threshold.",
      "use": "After a stretch, a doji is the first sign that conviction is cracking.",
      "caveats": "In a sideways market they appear constantly, so the location carries the whole signal.",
      "pairs": "The N-bar high and low distances, so they only count at an extreme, and liquidation volume."
    },
    "liq": false
  },
  {
    "id": "hammer",
    "name": "Hammer",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "ratio",
        "label": "Wick/body min",
        "def": 2,
        "min": 1,
        "max": 10,
        "int": false
      }
    ],
    "edu": {
      "what": "A bar with a long lower wick and a small body near its high, so a sell-off was rejected inside the bar.",
      "settings": "The lower wick must be at least twice the body by default.",
      "use": "The reversal signature to look for when a forced sell-off is being absorbed.",
      "caveats": "A hammer into support is evidence, while the same bar inside a collapse is just a pause.",
      "pairs": "Liquidation volume and an extreme CCI reading."
    },
    "liq": false
  },
  {
    "id": "shooting_star",
    "name": "Shooting star",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "ratio",
        "label": "Wick/body min",
        "def": 2,
        "min": 1,
        "max": 10,
        "int": false
      }
    ],
    "edu": {
      "what": "The inverse of a hammer: a long upper wick with the body near the low, so a rally was sold within the bar.",
      "settings": "The upper wick must be at least twice the body by default.",
      "use": "Fades of a short squeeze, where a spike gets sold back inside the same bar.",
      "caveats": "The location rule is the same as for the hammer: at resistance it means something, mid-collapse it does not.",
      "pairs": "Liquidation imbalance on the side being squeezed, and Williams %R near its upper threshold."
    },
    "liq": false
  },
  {
    "id": "marubozu",
    "name": "Marubozu",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "bodyMinPct",
        "label": "Min body %",
        "def": 85,
        "min": 50,
        "max": 100,
        "int": true
      }
    ],
    "edu": {
      "what": "A bar with almost no wick, reported as 1 for bullish and -1 for bearish, so one side owned the whole range.",
      "settings": "A body of at least 85 percent of the range is the default.",
      "use": "A conviction bar for continuation entries in the direction of the trend.",
      "caveats": "Late in a long move, this level of conviction often marks the exhaustion bar.",
      "pairs": "Volume z-score for real turnover behind it, and the ribbon for direction."
    },
    "liq": false
  },
  {
    "id": "outside_bar",
    "name": "Outside bar",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [],
    "edu": {
      "what": "A bar whose range covers the whole of the previous bar's range, so both sides ran their stops inside one candle.",
      "settings": "No parameters.",
      "use": "A volatility event marker, where the side the bar closes on usually carries the next few bars.",
      "caveats": "The pattern has no direction of its own, so the close decides.",
      "pairs": "Close position for the verdict, and liquidation counts for the cause."
    },
    "liq": false
  },
  {
    "id": "three_soldiers",
    "name": "Soldiers (bull run)",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "n",
        "label": "Candles",
        "def": 3,
        "min": 2,
        "max": 5,
        "int": true
      },
      {
        "key": "minBodyPct",
        "label": "Min body %",
        "def": 55,
        "min": 10,
        "max": 95,
        "int": true
      }
    ],
    "edu": {
      "what": "Several consecutive strong-bodied bars closing higher, which reads as sustained buying rather than one spike.",
      "settings": "Three bars with bodies of at least 55 percent of range is the default.",
      "use": "A trend starting out of a base, or a warning of overextension when the pattern appears far from the mean.",
      "caveats": "By the third bar the move is already several bars old, so any entry needs a plan for the pullback.",
      "pairs": "A regression slope turning positive, and a low volatility percentile at the start."
    },
    "liq": false
  },
  {
    "id": "three_crows",
    "name": "Crows (bear run)",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "n",
        "label": "Candles",
        "def": 3,
        "min": 2,
        "max": 5,
        "int": true
      },
      {
        "key": "minBodyPct",
        "label": "Min body %",
        "def": 55,
        "min": 10,
        "max": 95,
        "int": true
      }
    ],
    "edu": {
      "what": "The mirror of the soldiers: several consecutive strong-bodied bars closing lower.",
      "settings": "Three bars with bodies of at least 55 percent of range is the default.",
      "use": "Confirmation of a breakdown, or a capitulation marker when liquidation volume spikes on the final bar.",
      "caveats": "It is late by construction, and in a range the third bar is often the local low.",
      "pairs": "Liquidation volume on the last bar, which turns it into a reversal watch."
    },
    "liq": false
  },
  {
    "id": "wick_upper",
    "name": "Upper wick %",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 60,
    "params": [],
    "edu": {
      "what": "The upper wick as a percentage of the bar's range, which measures the share of the bar given back from its high.",
      "settings": "No parameters; the threshold does the work, and 60 percent or more means rejection dominates the bar.",
      "use": "A continuous alternative to the shooting star, where you set your own rejection threshold.",
      "caveats": "One bar of rejection is not a top, so look for it at a stretched level.",
      "pairs": "Distance to the N-bar high near zero, and liquidation imbalance on the side being squeezed."
    },
    "liq": false
  },
  {
    "id": "wick_lower",
    "name": "Lower wick %",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 60,
    "params": [],
    "edu": {
      "what": "The lower wick as a percentage of the bar's range, which is how much of a sell-off was bought back.",
      "settings": "No parameters, and 60 percent or more means most of the bar is a flush that was bought back.",
      "use": "The hammer pattern turned into a dial, so the threshold can be tuned to the pair.",
      "caveats": "In a genuine breakdown the first flush that gets bought back is often flushed again.",
      "pairs": "Liquidation volume, and the median distance row for a flush below an unmoved median."
    },
    "liq": false
  },
  {
    "id": "range_pct",
    "name": "Bar range %",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 2,
    "params": [],
    "edu": {
      "what": "The span from high to low on the current bar, as a percentage of price, with no smoothing.",
      "settings": "No parameters.",
      "use": "Either an event detector when the reading is high or a quiet filter while it is low.",
      "caveats": "Readings on a single bar are spiky by nature, which is the purpose of the measure.",
      "pairs": "ATR percentage, the smoothed version, for comparing this bar with normal conditions."
    },
    "liq": false
  },
  {
    "id": "nr7",
    "name": "Narrow range (NR-n)",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "n",
        "label": "Lookback",
        "def": 7,
        "min": 3,
        "max": 20,
        "int": true
      }
    ],
    "edu": {
      "what": "Reports whether the current bar has the tightest range out of the last N bars.",
      "settings": "N of 7 is the conventional choice, and the value is available for any N in the allowed range.",
      "use": "Breakout timing, since a narrow bar inside a squeeze marks the tightest point of the coil.",
      "caveats": "Compression predicts expansion and never direction.",
      "pairs": "The squeeze condition, so two compression measures agree, and the break itself for direction."
    },
    "liq": false
  },
  {
    "id": "tweezer_bottom",
    "name": "Tweezer bottom",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "tolPct",
        "label": "Low match %",
        "def": 0.1,
        "min": 0.01,
        "max": 1,
        "int": false
      }
    ],
    "edu": {
      "what": "Two consecutive bars whose lows match closely, the first closing lower and the second higher, so one level was defended twice.",
      "settings": "The lows must match within 0.1 percent by default; widen the tolerance on volatile pairs.",
      "use": "A reversal read at a tested low, where the second test holding plus a colour flip says the level is real.",
      "caveats": "Two bars are thin evidence, so the third bar either confirms it or ruins it.",
      "pairs": "Liquidation volume on the first bar, and the lower wick measure on both."
    },
    "liq": false
  },
  {
    "id": "tweezer_top",
    "name": "Tweezer top",
    "cat": "pattern",
    "unit": "",
    "defThreshold": 0,
    "params": [
      {
        "key": "tolPct",
        "label": "High match %",
        "def": 0.1,
        "min": 0.01,
        "max": 1,
        "int": false
      }
    ],
    "edu": {
      "what": "Two consecutive bars whose highs match closely, the first closing higher and the second lower, so one level rejected price twice.",
      "settings": "The highs must match within 0.1 percent by default.",
      "use": "Fading a squeeze into a defended level, alongside evidence of who was being liquidated.",
      "caveats": "A strong trend will run straight through it, so a regime filter is essential.",
      "pairs": "The EMA ribbon, so the fade is only taken against a tangled or bearish stack, and the shooting star."
    },
    "liq": false
  },
  {
    "id": "close_pos",
    "name": "Close position in bar",
    "cat": "pattern",
    "unit": "%",
    "defThreshold": 20,
    "params": [],
    "edu": {
      "what": "Where the bar closed within its own range, from 0 at the low to 100 at the high.",
      "settings": "No parameters.",
      "use": "A qualifier for any other signal bar, since a close near the top or bottom of the range carries its conviction forward.",
      "caveats": "It only means something when the bar actually travelled, so gate it with the range measure.",
      "pairs": "The outside bar row, where this decides which side of the stop run won, and most other patterns."
    },
    "liq": false
  },
  {
    "id": "liq_volume",
    "name": "Liquidation volume",
    "cat": "liquidation",
    "unit": "USD",
    "defThreshold": 100000,
    "params": [
      {
        "key": "windowMin",
        "label": "Window (min)",
        "def": 5,
        "min": 1,
        "max": 120,
        "int": true
      }
    ],
    "edu": {
      "what": "The dollar total of forced liquidations on the pair over the last N minutes, taken from the local print archive.",
      "settings": "A 5-minute window is the default, and the threshold has to be calibrated to the pair, since six figures is large on a small pair and ordinary on a major.",
      "use": "The primary cascade detector: a spike while price is stretched from its volume-weighted anchor describes the reversal this family exists to find.",
      "caveats": "The archive only fills while a live feed is running, because no historical endpoint exists, so a young install has little to compare against.",
      "pairs": "An oscillator extreme and a rejection wick, which supply confirmation and timing."
    },
    "liq": true
  },
  {
    "id": "liq_count",
    "name": "Liquidation prints",
    "cat": "liquidation",
    "unit": "",
    "defThreshold": 5,
    "params": [
      {
        "key": "windowMin",
        "label": "Window (min)",
        "def": 5,
        "min": 1,
        "max": 120,
        "int": true
      }
    ],
    "edu": {
      "what": "The number of separate liquidation prints in the window, which distinguishes a crowd from a single large position.",
      "settings": "A 5-minute window is the default, and five or more prints is a cluster rather than a stray stop.",
      "use": "Cluster detection, where many prints with moderate volume read as a grinding squeeze rather than a single flush.",
      "caveats": "Counts scale with pair size, and the archive shares the young-install limitation of the volume measure.",
      "pairs": "The liquidation volume row, since the two together separate a single large exit from a retail grind."
    },
    "liq": true
  },
  {
    "id": "liq_imbalance",
    "name": "Liquidation imbalance",
    "cat": "liquidation",
    "unit": "%",
    "defThreshold": 50,
    "params": [
      {
        "key": "windowMin",
        "label": "Window (min)",
        "def": 5,
        "min": 1,
        "max": 120,
        "int": true
      }
    ],
    "edu": {
      "what": "Which side of the book is being liquidated, running from -100 when only shorts are liquidated to 100 when only longs are.",
      "settings": "A 5-minute window is the default, and beyond about 50 in either direction the cascade is clearly one-sided.",
      "use": "Supplies direction once the volume measure has established that a cascade is happening.",
      "caveats": "Readings near zero describe a two-sided washout, which is usually the case to leave alone.",
      "pairs": "Volume for size, this row for direction, and a wick pattern for timing."
    },
    "liq": true
  },
  {
    "id": "liq_max",
    "name": "Largest liquidation",
    "cat": "liquidation",
    "unit": "USD",
    "defThreshold": 50000,
    "params": [
      {
        "key": "windowMin",
        "label": "Window (min)",
        "def": 5,
        "min": 1,
        "max": 120,
        "int": true
      }
    ],
    "edu": {
      "what": "The largest single liquidation print in the window.",
      "settings": "A 5-minute window is the default, and the threshold needs calibrating per pair because typical position sizes differ enormously.",
      "use": "Detection of a single forced exit, since one very large print often marks the extreme of a move where a series of small prints would not.",
      "caveats": "One global threshold cannot work across pairs with different typical position sizes.",
      "pairs": "A low print count alongside a high maximum, which is the signature of one position being closed out."
    },
    "liq": true
  },
  {
    "id": "liq_pace",
    "name": "Liquidation acceleration",
    "cat": "liquidation",
    "unit": "×",
    "defThreshold": 3,
    "params": [
      {
        "key": "windowMin",
        "label": "Window (min)",
        "def": 5,
        "min": 1,
        "max": 60,
        "int": true
      }
    ],
    "edu": {
      "what": "Liquidation volume in the current window divided by the volume in the window before it, capped at 99.",
      "settings": "A 5-minute window puts the last five minutes against the five minutes before it.",
      "use": "Tells you whether a cascade is building or exhausting, with a falling ratio after a spike being the exhaustion read.",
      "caveats": "Ratios misbehave when the base window is nearly empty, so an absolute floor on volume belongs alongside it.",
      "pairs": "A liquidation volume floor below, and a hammer above, which quantifies the exhaustion reversal."
    },
    "liq": true
  }
] as const;

export function indicatorCatalogue() {
  return { indicators, ok: true as const, timeframes };
}
