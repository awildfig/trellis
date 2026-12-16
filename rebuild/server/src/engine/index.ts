/**
 * The engine client, as one import.
 *
 *     import { EngineClient, loadEngineConfig } from "./src/engine/index.ts";
 *
 * The client is deliberately the only thing that knows the core is a child
 * process: callers ask `call("bands", {...})` and get a reply frame, or a
 * rejection that says why no reply exists.
 */

export { EngineClient, EngineTransportError, EngineUnavailableError } from "./client.ts";
export type {
  CallOptions,
  EngineOptions,
  EngineRefusal,
  EngineState,
  EngineStatus,
  EngineTransportCode,
} from "./client.ts";
export { defaultEngineBinary, loadEngineConfig } from "./config.ts";
export type { EngineConfig, EngineTransport } from "./config.ts";
