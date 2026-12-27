// A stand-in for Tuya Cloud with one Coway-like aircond, for tests only. It checks every signature.
import { createHash, createHmac } from "node:crypto";
export const S = { calls: [], online: true, token: "T1", obey: true, lag: 0, state: { switch: true, temp_set: 220, mode: "cold", fan_speed_enum: "low", switch_vertical: true, mode_eco: false, countdown_set: "cancel", gentle_wind: false } };
const SPEC = { category: "kt", functions: [["switch", "Boolean", "{}"], ["temp_set", "Integer", '{"unit":"℃","min":160,"max":310,"scale":1,"step":10}'], ["mode", "Enum", '{"range":["auto","cold","wet","wind"]}'], ["fan_speed_enum", "Enum", '{"range":["low","mid","high","auto","strong"]}'], ["switch_vertical", "Boolean", "{}"], ["mode_eco", "Boolean", "{}"], ["countdown_set", "Enum", '{"range":["cancel","1h","2h","4h"]}']].map(([code, type, values]) => ({ code, type, values })), status: [{ code: "temp_current", type: "Integer", values: '{"min":-20,"max":100}' }] };
const MODEL = { model: JSON.stringify({ modelId: "x", services: [{ code: "", properties: [{ code: "switch", accessMode: "rw", typeSpec: { type: "bool" } }, { code: "gentle_wind", name: "Gentle", accessMode: "rw", typeSpec: { type: "bool" } }, { code: "odd_thing", name: "Odd", accessMode: "rw", typeSpec: { type: "string" } }, { code: "boolCode", name: "Switches", accessMode: "rw", typeSpec: { type: "string" } }] }] }) };
const INFO = () => ({ id: "coway0001", name: "Coway Bilik", category: "kt", product_name: "F Series", product_id: "p1", model: "CAC12", online: S.online, status: Object.entries(S.state).filter(([k]) => k !== "gentle_wind").map(([code, value]) => ({ code, value })) });
export const tuyaCloud = async (url, o) => {
  const u = new URL(url), path = u.pathname + u.search, h = o.headers, body = o.body ?? "", no = (code, msg) => Response.json({ success: false, code, msg }), yes = (result) => Response.json({ success: true, result });
  const token = h.access_token ?? "", sign = createHmac("sha256", "secret").update(h.client_id + token + h.t + h.nonce + `${o.method}\n${createHash("sha256").update(body).digest("hex")}\n\n${path}`).digest("hex").toUpperCase();
  if (h.client_id !== "id" || sign !== h.sign) return no(1004, "sign invalid"); S.calls.push(`${o.method} ${u.host.split(".")[1]} ${path}`);
  if (path.startsWith("/v1.0/token")) return yes({ access_token: S.token, expire_time: 7200 });
  if (token !== S.token) return no(1010, "token invalid"); if (S.fail) return no(...S.fail);
  if (path.startsWith("/v1.0/iot-01/associated-users/devices")) return yes({ devices: u.host.includes("tuyaeu") ? [INFO(), { id: "lamp00001", name: "Lampu", category: "dj", online: true }] : [], has_more: false });
  if (path === "/v1.0/devices/coway0001") return yes(INFO()); if (path.endsWith("/specifications")) return yes(SPEC); if (path.endsWith("/model")) return yes(MODEL);
  if (path.endsWith("/shadow/properties")) return yes({ properties: Object.entries(S.state).map(([code, value]) => ({ code, value })) });
  const put = (m) => { if (S.obey) setTimeout(() => Object.assign(S.state, m), S.lag); };
  if (path.endsWith("/commands")) { if (!S.online) return no(2001, "device is offline"); put(Object.fromEntries(JSON.parse(body).commands.map((c) => [c.code, c.value]))); return yes(true); }
  if (path.endsWith("/properties/issue")) { put(JSON.parse(JSON.parse(body).properties)); return yes({}); }
  return no(1106, "permission deny");
};
