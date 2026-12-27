// The real worker in front of the stand-in cloud, for the emulator: node test/server.mjs PORT. /_state and /_set?json are for the test only.
import { createServer } from "node:http";
import { backend } from "../src/worker.js";
import { S, tuyaCloud } from "./tuya.mjs";
const app = backend(tuyaCloud), env = { TUYA_ACCESS_ID: "id", TUYA_ACCESS_SECRET: "secret", APP_KEY: "a-long-enough-key" }; S.lag = 1200;
createServer(async (q, r) => {
  if (q.url === "/_state") return r.end(JSON.stringify(S.state)); if (q.url.startsWith("/_set?")) { const v = JSON.parse(decodeURIComponent(q.url.slice(6).replaceAll("+", " "))); Object.assign(S.state, v.state); delete v.state; Object.assign(S, v); return r.end("ok"); }
  let b = ""; for await (const x of q) b += x; const a = await app(new Request(`http://127.0.0.1${q.url}`, { method: q.method, headers: q.headers, body: b || undefined }), env); r.writeHead(a.status, { "Content-Type": "application/json" }); r.end(await a.text());
}).listen(Number(process.argv[2]), "0.0.0.0");
