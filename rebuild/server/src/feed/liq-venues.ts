import { splitVenueSymbol, type LiqPrintInput } from "./ring.ts";

type WireRow = Record<string, unknown>;
type BinanceSource = "binance-usdt" | "binance-inverse";

function record(value: unknown): WireRow | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as WireRow : undefined;
}

/** The sampled force-order stream: one event per symbol per second at most. */
export function* binancePrints(
  message: unknown,
  source: BinanceSource,
  sizes: ReadonlyMap<string, number>,
  stamp: (time: unknown) => Partial<LiqPrintInput>,
): Iterable<LiqPrintInput> {
  const body = record(message)?.data ?? message;
  for (const event of Array.isArray(body) ? body : [body]) {
    const frame = record(event);
    if (frame?.e !== "forceOrder") continue;
    const order = record(frame.o);
    if (!order) continue;
    const nativeSymbol = String(order.s ?? "");
    const pair = splitVenueSymbol(nativeSymbol);
    const inverse = source === "binance-inverse";
    // Both hosts can now send both markets. Older frames carry only the symbol.
    if (order.st !== undefined && Number(order.st) !== (inverse ? 2 : 1)) continue;
    if (pair?.quote !== (inverse ? "USD" : "USDT")) continue;
    const qty = Number.parseFloat(String(order.q ?? ""));
    const price = Number.parseFloat(String(order.ap ?? order.p ?? ""));
    const side = String(order.S ?? "").toUpperCase();
    if (!(qty > 0) || !(price > 0) || (side !== "BUY" && side !== "SELL")) continue;
    const publishedSize = sizes.get(nativeSymbol);
    const contractSize = inverse ? publishedSize ?? (pair.base === "BTC" ? 100 : 10) : price;
    yield {
      source, nativeSymbol, base: pair.base, price, sizeUsd: qty * contractSize,
      side: side === "SELL" ? "long" : "short",
      ...(inverse && publishedSize === undefined ? { sizeEstimated: true as const } : {}),
      ...stamp(Object.hasOwn(order, "T") ? order.T : frame.E),
    };
  }
}

export interface OkxContract {
  readonly value: number;
  readonly inverse: boolean;
}

export function okxSource(nativeSymbol: unknown): string | null {
  const quote = splitVenueSymbol(nativeSymbol)?.quote;
  return quote ? "okx-" + (quote === "USD" ? "inverse" : quote.toLowerCase()) : null;
}

/** OKX quantities are contracts. An instrument without metadata contributes no print. */
export function* okxPrints(
  message: unknown,
  contracts: ReadonlyMap<string, OkxContract>,
  now: number,
): Iterable<LiqPrintInput> {
  const frame = record(message);
  if (record(frame?.arg)?.channel !== "liquidation-orders" || !Array.isArray(frame?.data)) return;
  for (const event of frame.data) {
    const row = record(event);
    const nativeSymbol = String(row?.instId ?? "");
    const source = okxSource(nativeSymbol);
    const contract = contracts.get(nativeSymbol);
    if (!source || !contract || !Array.isArray(row?.details)) continue;
    for (const detail of row.details) {
      const order = record(detail);
      const qty = Number.parseFloat(String(order?.sz ?? ""));
      const price = Number.parseFloat(String(order?.bkPx ?? order?.px ?? ""));
      const side = String(order?.side ?? "").toLowerCase();
      if (!(qty > 0) || !(price > 0) || (side !== "buy" && side !== "sell")) continue;
      const ts = Number(order?.ts ?? now);
      yield {
        source, nativeSymbol, price,
        // The reference uses the reported price only for linear contracts.
        sizeUsd: qty * contract.value * (contract.inverse ? 1 : price),
        side: side === "sell" ? "long" : "short",
        ts: Number.isFinite(ts) && ts > 0 ? ts : now,
      };
    }
  }
}
