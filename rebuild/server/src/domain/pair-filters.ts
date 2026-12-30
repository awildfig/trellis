import type { Problem } from "./bot-builder.ts";

const AMOUNTS = new Map([
  ["max30dMovePct", "Maximum 30-day move"],
  ["max4hMovePct", "Maximum 4-hour move"],
  ["maxFundingAbs", "Maximum funding rate"],
  ["minLeverage", "Minimum pair leverage"],
  ["minMarketOrderSizeUsd", "Minimum market order size"],
  ["minPositionSizeUsd", "Minimum position size"],
  ["minRolling24hVolumeUsdt", "Minimum 24h volume"],
  ["maxRolling24hVolumeUsdt", "Maximum 24h volume"],
]);

type Section = Record<string, unknown>;

/** Validate edited filters and any range they affect. Null resets a filter. */
export function validatePairFilters(patch: unknown, merged: Section = {}): Problem[] {
  if (patch === undefined || patch === null) return [];
  if (typeof patch !== "object" || Array.isArray(patch)) {
    return [{ path: "filters", message: "Pair filters must be a settings object." }];
  }

  const fields = patch as Section;
  const problems: Problem[] = [];
  const add = (key: string, message: string) => problems.push({ path: `filters.${key}`, message });
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) continue;
    const amount = AMOUNTS.get(key);
    if (amount && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      add(key, `${amount} must be a number at or above zero.`);
    } else if (key === "max4hCandles" && (!Number.isSafeInteger(value) || Number(value) < 0)) {
      add(key, "4-hour candles measured must be a whole number at or above zero.");
    } else if (key === "refreshMin" && (!Number.isSafeInteger(value) || (value !== 0 && Number(value) < 10))) {
      add(key, "Enter 0 or a whole number of minutes from 10 for pair refresh.");
    } else if (key === "minAssetMarketCapUsd" && value !== "") {
      const numeric = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
      if (typeof numeric !== "number" || !Number.isFinite(numeric) || numeric < 0) {
        add(key, "Minimum market cap must be a number at or above zero.");
      }
    } else if (["excludeDelisting", "excludeStTagged"].includes(key) && typeof value !== "boolean") {
      add(key, "Choose whether to skip these pairs.");
    } else if (["blacklist", "excludedCategories", "disabled"].includes(key) &&
      (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()))) {
      add(key, "Enter a list of non-empty names.");
    }
  }

  if ("minRolling24hVolumeUsdt" in fields || "maxRolling24hVolumeUsdt" in fields) {
    const min = merged.minRolling24hVolumeUsdt;
    const max = merged.maxRolling24hVolumeUsdt;
    if (typeof min === "number" && typeof max === "number" && max > 0 && min > max) {
      add("maxRolling24hVolumeUsdt", "Maximum 24h volume must be at least the minimum, or 0 to turn it off.");
    }
  }
  return problems;
}
