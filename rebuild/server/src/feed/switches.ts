/** Background market data runs only after a user enables its worker. */
export function liveDataOn(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TRELLIS_OFFLINE ?? "").trim() !== "1" && (flag ?? "").trim() === "1";
}
