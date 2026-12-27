/**
 * CinematicOS backend: the only place that holds the Tuya Access ID and Access Secret.
 *
 *   tablet  --https + APP_KEY-->  this worker  --signed https-->  Tuya Cloud  -->  Smart Life account  -->  aircond
 *
 * Secrets (set in the hosting account, never in this repository): TUYA_ACCESS_ID, TUYA_ACCESS_SECRET, APP_KEY.
 * Nothing is logged here, because a log could hold a token.
 */
const VERSION = 1;
export const CENTRES = {
  sg: "https://openapi-sg.iotbing.com", us: "https://openapi.tuyaus.com", eu: "https://openapi.tuyaeu.com",
  ueaz: "https://openapi-ueaz.tuyaus.com", weaz: "https://openapi-weaz.tuyaeu.com", in: "https://openapi.tuyain.com", cn: "https://openapi.tuyacn.com",
};
const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (t) => hex(await crypto.subtle.digest("SHA-256", enc.encode(t)));
const mac = async (secret, t) => hex(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(t))).toUpperCase();
/** An error the app can explain. [kind]: setup, tuya_key, permission, expired, limit, device_offline, gone, refused, cloud */
export class Trouble extends Error { constructor(kind, message, code) { super(message); this.kind = kind; this.code = code; } }
const KINDS = { 1004: "tuya_key", 1005: "tuya_key", 1001: "tuya_key", 2009: "tuya_key", 1106: "permission", 28841105: "expired", 28841002: "expired", 28841004: "limit", 28841101: "permission", 40000309: "limit", 2001: "device_offline", 2017: "gone", 2008: "refused", 1109: "refused" };
const EXPIRED = new Set([1010, 1011, 1012]);

/** What one running copy of the worker remembers: a token until it runs out, and the description of each device for ten minutes. */
export class Tuya {
  constructor(env, net = fetch, now = Date.now) { this.id = env.TUYA_ACCESS_ID.trim(); this.secret = env.TUYA_ACCESS_SECRET.trim(); this.net = net; this.now = now; this.centre = CENTRES[env.TUYA_CENTRE] ? env.TUYA_CENTRE : ""; this.token = null; this.kept = new Map(); }

  async raw(centre, method, path, body, token = "") {
    const t = String(this.now()), nonce = crypto.randomUUID(), text = body ? JSON.stringify(body) : "";
    const sign = await mac(this.secret, this.id + token + t + nonce + `${method}\n${await sha(text)}\n\n${path}`);
    const headers = { client_id: this.id, sign, t, nonce, sign_method: "HMAC-SHA256", "Content-Type": "application/json" }; if (token) headers.access_token = token;
    let r, j;
    try { r = await this.net(CENTRES[centre] + path, { method, headers, body: text || undefined, signal: AbortSignal.timeout(10000) }); j = await r.json(); } catch { throw new Trouble("cloud", "Tuya Cloud did not answer"); }
    if (j.success) return j.result;
    throw Object.assign(new Trouble(KINDS[j.code] ?? "refused", String(j.msg ?? "").slice(0, 160), j.code), { expired: EXPIRED.has(j.code) });
  }
  /** Tuya hands out tokens for two hours; a new one is taken a minute before the end or as soon as one is refused. */
  async enter(centre) {
    if (this.token?.centre === centre && this.token.until > this.now()) return this.token.value;
    const r = await this.raw(centre, "GET", "/v1.0/token?grant_type=1");
    this.token = { centre, value: r.access_token, until: this.now() + r.expire_time * 1000 - 60000 }; return r.access_token;
  }
  async on(centre, method, path, body) {
    try { return await this.raw(centre, method, path, body, await this.enter(centre)); }
    catch (e) { if (!e.expired) throw e; this.token = null; return await this.raw(centre, method, path, body, await this.enter(centre)); }
  }
  async ask(method, path, body) { if (!this.centre) await this.devices(); return this.on(this.centre, method, path, body); }

  async listed(centre) {
    const all = []; let key = "";
    for (let i = 0; i < 5; i++) {
      const r = await this.on(centre, "GET", `/v1.0/iot-01/associated-users/devices?${key ? `last_row_key=${encodeURIComponent(key)}&` : ""}size=100`);
      all.push(...(r.devices ?? [])); if (!r.has_more || !r.last_row_key) break; key = r.last_row_key;
    }
    return all;
  }
  /** The linked account lives in one data centre: the first one that shows devices is kept. */
  async devices(hint = "") {
    if (this.centre) return (await this.listed(this.centre)).map(brief);
    let empty = "", last;
    for (const c of new Set([...(CENTRES[hint] ? [hint] : []), ...Object.keys(CENTRES)])) {
      try { const all = await this.listed(c); if (all.length) { this.centre = c; return all.map(brief); } empty ||= c; } catch (e) { if (!last || last.kind === "tuya_key" || last.kind === "cloud") last = e; }
    }
    if (empty) { this.token = null; return []; }
    throw last;
  }

  /** The device with its real datapoints: Tuya's standard instructions first, then those only the maker's own model has. */
  async device(id, fresh = false) {
    const old = this.kept.get(id); if (!fresh && old && old.until > this.now()) return old.value;
    const p = encodeURIComponent(id), quiet = (x) => x.catch((e) => { if (e.kind === "cloud") throw e; return null; });
    const info = await this.ask("GET", `/v1.0/devices/${p}`), infrared = String(info.category ?? "").startsWith("infrared_ac");
    const [spec, model] = infrared ? [null, null] : await Promise.all([quiet(this.ask("GET", `/v1.0/devices/${p}/specifications`)), quiet(this.ask("GET", `/v2.0/cloud/thing/${p}/model`))]);
    const dps = infrared ? IR : points(spec, model);
    const value = { ...brief(info), schema: dps, hub: infrared ? await this.hub(id) : undefined };
    this.kept.set(id, { value, until: this.now() + 600000 }); return value;
  }
  async hub(id) {
    for (const d of await this.listed(this.centre)) if (["wnykq", "hwktwkq", "wsdykq"].includes(d.category)) {
      const r = await this.ask("GET", `/v2.0/infrareds/${encodeURIComponent(d.id)}/remotes`).catch(() => []); if (r.some((x) => x.remote_id === id)) return d.id;
    }
    throw new Trouble("gone", "No infrared hub holds this remote");
  }
  async state(id) {
    const d = await this.device(id), p = encodeURIComponent(id);
    if (d.hub) {
      const r = await this.ask("GET", `/v2.0/infrareds/${encodeURIComponent(d.hub)}/remotes/${p}/ac/status`).catch((e) => { if (e.kind === "refused") return {}; throw e; });
      const s = {}; if (r.power != null) s.power = String(r.power) === "1"; if (r.mode != null) s.mode = String(r.mode); if (r.temp != null) s.temp = Math.round(Number(r.temp)); if (r.wind != null) s.wind = String(r.wind);
      return { online: true, confirms: false, state: s };
    }
    const own = d.schema.some((x) => x.via === "thing");
    const [info, shadow] = await Promise.all([this.ask("GET", `/v1.0/devices/${p}`), own ? this.ask("GET", `/v2.0/cloud/thing/${p}/shadow/properties`) : null]);
    const state = {}, known = new Map(d.schema.map((x) => [x.code, x.via]));
    for (const x of shadow?.properties ?? []) if (known.get(x.code) === "thing") state[x.code] = x.value;
    for (const x of info.status ?? []) if (known.get(x.code) === "std") state[x.code] = x.value;
    return { online: !!info.online, confirms: true, state };
  }
  /** Only datapoints that this device has, may be written, and values its own description allows. */
  async command(id, want) {
    const d = await this.device(id), p = encodeURIComponent(id), std = [], thing = {}, names = Object.keys(want ?? {});
    if (!names.length || names.length > 20) throw new Trouble("refused", "No command");
    for (const code of names) {
      const dp = d.schema.find((x) => x.code === code && x.write), v = want[code];
      if (!dp || !fits(dp, v)) throw new Trouble("refused", `${code} does not take this value`);
      if (dp.via === "thing") thing[code] = v; else std.push({ code, value: v });
    }
    if (d.hub) {
      const full = { ...(await this.state(id)).state, ...want }, body = { power: full.power ? 1 : 0 };
      if (full.power) for (const k of ["mode", "temp", "wind"]) if (full[k] != null) body[k] = Number(full[k]);
      await this.ask("POST", `/v2.0/infrareds/${encodeURIComponent(d.hub)}/air-conditioners/${p}/scenes/command`, body); return;
    }
    if (std.length) await this.ask("POST", `/v1.0/devices/${p}/commands`, { commands: std });
    if (Object.keys(thing).length) await this.ask("POST", `/v2.0/cloud/thing/${p}/shadow/properties/issue`, { properties: JSON.stringify(thing) });
  }
}
const brief = (d) => ({ id: d.id, name: d.name ?? "", category: d.category ?? "", product: d.product_name ?? "", product_id: d.product_id ?? "", model: d.model ?? "", online: !!d.online });
/** An aircond remote in an infrared hub has no datapoints of its own; these are the fields of Tuya's infrared service. */
const IR = [{ code: "power", kind: "bool", write: true, via: "ir" }, { code: "mode", kind: "enum", range: ["0", "2", "3", "4"], words: ["cold", "auto", "wind", "wet"], write: true, via: "ir" }, { code: "temp", kind: "number", min: 16, max: 30, scale: 0, step: 1, unit: "℃", write: true, via: "ir" }, { code: "wind", kind: "enum", range: ["0", "1", "2", "3"], words: ["auto", "low", "mid", "high"], write: true, via: "ir" }];
const read = (t) => { try { return typeof t === "string" ? JSON.parse(t || "{}") : t ?? {}; } catch { return {}; } };
const shape = (type, v) => ({ kind: { boolean: "bool", bool: "bool", enum: "enum", integer: "number", value: "number" }[String(type).toLowerCase()] ?? "other", range: v.range?.map(String), min: v.min, max: v.max, scale: v.scale ?? 0, step: v.step ?? 1, unit: v.unit });
export function points(spec, model) {
  const all = new Map(), put = (x) => { if (!all.has(x.code)) all.set(x.code, x); else if (x.write) all.get(x.code).write = true; };
  for (const [list, write] of [[spec?.functions, true], [spec?.status, false]]) for (const f of list ?? []) put({ code: f.code, name: f.name ?? "", ...shape(f.type, read(f.values)), write, via: "std" });
  for (const s of read(model?.model).services ?? []) for (const f of s.properties ?? []) if (!all.has(f.code)) put({ code: f.code, name: f.name ?? "", ...shape(f.typeSpec?.type, f.typeSpec ?? {}), write: String(f.accessMode).includes("w"), via: "thing" });
  return [...all.values()];
}
/** Functions of makers that pack several switches into two bytes, written as four hex digits. Any other value of an unknown kind stays refused. */
const packed = (d, v) => d.kind === "other" && d.code === "boolCode" && typeof v === "string" && /^[0-9a-fA-F]{4}$/.test(v);
const fits = (d, v) => packed(d, v) || (d.kind === "bool" ? typeof v === "boolean" : d.kind === "enum" ? typeof v === "string" && d.range?.includes(v) : d.kind === "number" ? Number.isInteger(v) && v >= (d.min ?? -Infinity) && v <= (d.max ?? Infinity) : false);

// ---- The door for the tablet ----

const answer = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
async function same(a, b) { const [x, y] = await Promise.all([sha(a), sha(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i); return d === 0; }
export function backend(net = (...a) => fetch(...a), now = Date.now) {
  let tuya = null, made = "", minute = 0, count = 0;
  return async (req, env) => {
    const url = new URL(req.url), [, what, id] = url.pathname.split("/"), local = ["127.0.0.1", "localhost", "10.0.2.2"].includes(url.hostname);
    if (url.protocol !== "https:" && !local) return answer(403, { error: "https" });
    const missing = ["APP_KEY", "TUYA_ACCESS_ID", "TUYA_ACCESS_SECRET"].filter((k) => !env[k]?.trim()); if (env.APP_KEY && env.APP_KEY.trim().length < 16) missing.push("APP_KEY (16 characters or more)");
    if (missing.length) return answer(503, { error: "setup", message: missing.join(", ") });
    const m = Math.floor(now() / 60000); if (m !== minute) { minute = m; count = 0; } if (++count > 120) return answer(429, { error: "limit" });
    if (!(await same((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""), env.APP_KEY.trim()))) return answer(401, { error: "key" });
    const stamp = env.TUYA_ACCESS_ID + env.TUYA_ACCESS_SECRET; if (!tuya || made !== stamp) { tuya = new Tuya(env, net, now); made = stamp; }
    if (!tuya.centre && CENTRES[req.headers.get("X-Centre")]) tuya.centre = req.headers.get("X-Centre");
    const ok = (b) => answer(200, { ...b, centre: tuya.centre, version: VERSION });
    try {
      if (req.method === "GET" && what === "devices") return ok({ devices: await tuya.devices() });
      if (id && /^[\w-]{4,64}$/.test(id)) {
        if (req.method === "GET" && what === "device") { const { hub, ...d } = await tuya.device(id, true); return ok({ device: d, ...(await tuya.state(id)) }); }
        if (req.method === "GET" && what === "state") return ok(await tuya.state(id));
        if (req.method === "POST" && what === "command") { const b = await req.json().catch(() => null); await tuya.command(id, b?.commands); return ok({ taken: true }); }
      }
      return answer(404, { error: "path" });
    } catch (e) { return e instanceof Trouble ? answer(502, { error: e.kind, code: e.code, message: e.message }) : answer(500, { error: "backend" }); }
  };
}
const serve = backend();
export default { fetch: (req, env) => serve(req, env) };
