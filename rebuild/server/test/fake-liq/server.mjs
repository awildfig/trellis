// A tiny local stand-in for the public liquidation stream, for screenshots and
// hand checks. It speaks just enough of the Bybit public socket: it answers
// pings and subscriptions, and sends a liquidation to every client when asked.
//
//   node test/fake-liq/server.mjs 8797
//   curl -XPOST localhost:8797/push -d '{"s":"ETHUSDT","S":"Buy","v":"20","p":"3000"}'
//
// "S":"Buy" is a long position being closed, as on Bybit. Point the desk at it
// with TRELLIS_BYBIT_WS=ws://127.0.0.1:8797.
import http from "node:http";
import { createHash } from "node:crypto";
const port = Number(process.argv[2] || 8797);
const clients = new Set();
const frame = (text) => { const b = Buffer.from(text); const head = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]); return Buffer.concat([head, b]); };
const server = http.createServer((req, res) => {
  if (req.method === "POST") { let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const row = JSON.parse(body); const msg = JSON.stringify({ topic: `allLiquidation.${row.s}`, type: "snapshot", ts: Date.now(), data: [{ T: Date.now(), ...row }] });
    for (const c of clients) c.write(frame(msg)); res.end(`sent to ${clients.size}\n`); }); return; }
  res.end("ok");
});
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  clients.add(socket); socket.on("close", () => clients.delete(socket)); socket.on("error", () => clients.delete(socket));
  let buf = Buffer.alloc(0);
  socket.on("data", (d) => { buf = Buffer.concat([buf, d]);
    while (buf.length >= 6) { let len = buf[1] & 127, off = 2; if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) break; const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)); for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      const op = buf[0] & 15; buf = buf.subarray(off + 4 + len);
      if (op === 8) { socket.end(); return; }
      if (op === 1) { try { const m = JSON.parse(data.toString()); if (m.op === "ping") socket.write(frame(JSON.stringify({ op: "pong", ret_msg: "pong", success: true })));
        else if (m.op === "subscribe" || m.op === "unsubscribe") socket.write(frame(JSON.stringify({ success: true, ret_msg: "", op: m.op, req_id: m.req_id }))); } catch {} } } });
});
server.listen(port, "127.0.0.1", () => console.log("fake liq ws on", port));
