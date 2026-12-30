import { createHash } from "node:crypto";
import type { BlofinManualPosition, BlofinVenue } from "../execution/blofin.ts";
import { VenueOrderUnreadable } from "../execution/types.ts";
import { closeSide } from "./leg-venue.ts";
import type { ManualPosition, ManualVenue } from "./bybit-manual-venue.ts";

type Kind = "stop" | "target";
type Exit = { id: string; client: string; kind: Kind; price: number; whole: boolean; orderPrice: number; triggerType: string };
type Levels = { stop?: number; target?: number };
type Identity = Pick<BlofinManualPosition, "symbol" | "side" | "id" | "openedAt">;
const KINDS = ["stop", "target"] as const;
const hash = (parts: Array<string | number>) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function blofinManualVenue(venue: BlofinVenue, ctx: string): ManualVenue {
  const prefix = (position: Identity) => `tm${hash([ctx, position.symbol, position.side, position.id, position.openedAt]).slice(0, 17)}`;
  const manualId = /^tm[0-9a-f]{17}[st][0-9a-f]{12}$/;
  const mine = (position: Identity, exit: Exit) => manualId.test(exit.client) &&
    exit.client.startsWith(prefix(position) + (exit.kind === "stop" ? "s" : "t")) && exit.whole &&
    exit.orderPrice === -1 && exit.triggerType === "mark";

  function exits(position: Identity, rows: Array<Record<string, unknown>>): Exit[] {
    const out: Exit[] = [];
    const instId = position.symbol.replace(/USDT$/, "-USDT");
    for (const row of rows) {
      if (!row || typeof row.instId !== "string") throw new VenueOrderUnreadable("BloFin returned an exit without an instrument.");
      if (row.instId !== instId || row.positionSide === (position.side === "long" ? "short" : "long")) continue;
      const id = typeof row.tpslId === "string" ? row.tpslId : "";
      const client = typeof row.clientOrderId === "string" ? row.clientOrderId : "";
      const size = Number(row.size);
      if (!id || row.positionSide !== position.side || row.side !== closeSide(position.side) || row.state !== "live" ||
        (size !== -1 && !(size > 0))) throw new VenueOrderUnreadable("BloFin returned an exit whose side, size or status could not be verified.");
      for (const kind of KINDS) {
        const field = kind === "stop" ? "sl" : "tp";
        const raw = row[`${field}TriggerPrice`];
        if (raw == null || raw === "" || Number(raw) === 0) continue;
        const price = Number(raw);
        if (!Number.isFinite(price) || price <= 0) throw new VenueOrderUnreadable("BloFin returned an exit with an unreadable trigger.");
        out.push({ id, client, kind, price, whole: size === -1, orderPrice: Number(row[`${field}OrderPrice`]), triggerType: String(row[`${field}TriggerPriceType`] ?? "") });
      }
      if (!out.some((exit) => exit.id === id)) throw new VenueOrderUnreadable("BloFin returned an exit without a readable trigger.");
    }
    return out;
  }

  async function current(pos: ManualPosition): Promise<BlofinManualPosition> {
    const latest = (await venue.manualPositions(pos.symbol)).find((row) => row.side === pos.side);
    if (!latest || latest.id !== pos.positionId || latest.openedAt !== pos.openedAt ||
      latest.size !== pos.size || latest.avgPrice !== pos.avgPrice) throw new Error("The BloFin position changed while its exits were being checked.");
    return latest;
  }

  async function retire(position: BlofinManualPosition, active: Exit[], kind: Kind, price: number): Promise<void> {
    const owned = active.filter((row) => row.kind === kind && mine(position, row));
    const accepted = owned.find((row) => row.price === price);
    if (!accepted) return;
    for (const row of owned) if (row.id !== accepted.id) await venue.stepStops.cancel(position.symbol, row.id);
  }

  async function nextId(position: BlofinManualPosition, kind: Kind, price: number): Promise<string> {
    let oldId = "";
    for (let i = 0; i < 6; i += 1) {
      const id = `${prefix(position)}${kind === "stop" ? "s" : "t"}${hash([price, oldId]).slice(0, 12)}`;
      const old = await venue.manualTpslHistory(position, id);
      if (!old) return id; // success lost before the read: the same id cannot submit twice
      if (typeof old.tpslId !== "string" || !old.tpslId || old.instId !== position.symbol.replace(/USDT$/, "-USDT") ||
        old.positionSide !== position.side || old.side !== closeSide(position.side) ||
        !["effective", "filled", "triggered", "canceled", "cancelled", "order_failed"].includes(String(old.state))) {
        throw new VenueOrderUnreadable("BloFin did not confirm the prior Manual exit's final status.");
      }
      oldId = old.tpslId;
    }
    throw new VenueOrderUnreadable("BloFin has too many previous Manual exits at this price to retry safely.");
  }

  const unavailable = async (): Promise<never> => { throw new Error("This Manual action is unavailable on BloFin Demo."); };
  return {
    source: venue,
    support: { venue: "blofin", feed: "polling", split: false, followStop: false },
    pollEveryMs: 3_000,
    async requireReady() {
      const positions = await venue.manualPositions();
      if (!positions.length) return;
      const active = await venue.manualTpsl();
      for (const position of positions) exits(position, active);
    },
    marketExitOnPassed: false,
    rules: (symbol) => venue.marketRules(symbol),
    priceStep: async (symbol) => (await venue.marketRules(symbol))?.priceStep ?? null,
    async positions(symbol) {
      const positions = await venue.manualPositions(symbol);
      if (!positions.length) return [];
      const orders = await venue.manualTpsl(symbol);
      return positions.map((position) => {
        const active = exits(position, orders);
        const whole = (kind: Kind) => active.find((exit) => exit.kind === kind && !mine(position, exit) && exit.whole)
          ?? active.find((exit) => exit.kind === kind && mine(position, exit));
        return {
          ...position, positionId: position.id, positionIdx: position.side === "long" ? 1 : 2,
          sizeText: String(position.size), stopLoss: whole("stop")?.price ?? null, takeProfit: whole("target")?.price ?? null,
          overlappingProtection: KINDS.some((kind) => active.filter((exit) => exit.kind === kind && mine(position, exit)).length > 1),
          staleProtection: active.some((exit) => manualId.test(exit.client) && !exit.client.startsWith(prefix(position))),
        };
      });
    },
    async ownExits(pos) {
      const position = await current(pos);
      const active = exits(position, await venue.manualTpsl(pos.symbol));
      if (active.some((exit) => exit.kind === "stop" && !exit.whole)) {
        throw new VenueOrderUnreadable("BloFin has a partial stop on this position. Leave it in place and manage the rest on BloFin.");
      }
      const target = await venue.manualLimitExit(position);
      return { stop: active.some((exit) => exit.kind === "stop" && !mine(position, exit)), target: target || active.some((exit) => exit.kind === "target" && !mine(position, exit)) };
    },
    async setLevels(pos, levels) {
      const position = await current(pos);
      for (const kind of KINDS) {
        const price = levels[kind];
        if (price === undefined) continue;
        let active = exits(position, await venue.manualTpsl(pos.symbol));
        if (active.some((exit) => exit.kind === kind && !mine(position, exit))) continue;
        if (kind === "target" && await venue.manualLimitExit(position)) continue;
        const existing = active.find((exit) => exit.kind === kind && mine(position, exit) && exit.price === price);
        if (!existing) {
          const id = await nextId(position, kind, price);
          await venue.placeManualProtection(position, kind, price, id);
          active = exits(position, await venue.manualTpsl(pos.symbol));
          if (!active.some((exit) => mine(position, exit) && exit.client === id && exit.kind === kind && exit.price === price)) {
            throw new VenueOrderUnreadable("BloFin has not confirmed the new Manual exit in its pending orders.");
          }
        }
        await retire(position, active, kind, price);
      }
    },
    async reconcileLevels(pos, levels: Levels) {
      if (!levels.stop && !levels.target) return;
      const position = await current(pos);
      const active = exits(position, await venue.manualTpsl(pos.symbol));
      for (const kind of KINDS) if (levels[kind] !== undefined) await retire(position, active, kind, levels[kind]!);
    },
    async retireLevels(pos) {
      await venue.requireManualMode();
      const position = { ...pos, id: pos.positionId };
      const owned = exits(position, await venue.manualTpsl(pos.symbol)).filter((row) => mine(position, row));
      for (const row of owned) await venue.stepStops.cancel(pos.symbol, row.id);
      return !owned.length;
    },
    openLevels: async () => [],
    placeLevel: unavailable,
    findLevel: unavailable,
    cancelLevel: unavailable,
    close: unavailable,
    closes: (symbol, side, _since, positionId) => positionId ? venue.manualClosedResult(symbol, side, positionId) : Promise.resolve([]),
  };
}
