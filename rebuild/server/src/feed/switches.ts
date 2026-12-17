/**
 * Whether a live market-data worker runs in this process.
 *
 * The Screener's liquidation feed and the pair list are on by default, so a
 * fresh install shows live data without any setup. `<FLAG>=0` switches one
 * off, `<FLAG>=1` forces it on, and `TRELLIS_OFFLINE=1` switches every one off
 * at once (tests and screenshots run that way, so they never reach out).
 */
export function liveDataOn(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (flag ?? "").trim();
  if (value === "1") return true;
  if (value === "0") return false;
  return (env.TRELLIS_OFFLINE ?? "").trim() !== "1";
}
