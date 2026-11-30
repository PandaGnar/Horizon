// Requests with headers fetch() won't set (Host, Sec-Fetch-Site), and slow requests that stop before their last byte.
import http from "node:http";

/** Sends one request to `base` with exactly these headers; resolves with { status, body } (body parsed when JSON). */
export function raw(base, method, pathname, headers = {}, body) {
  const { port } = new URL(base);
  const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname,
      headers: { ...(data === undefined ? {} : { "content-length": Buffer.byteLength(data) }), ...headers } }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let parsed = text;
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

export const JSON_TYPE = { "content-type": "application/json" };

/**
 * Opens POST `pathname` with `token`, sends the headers and all but the last byte of the body, and returns a
 * function that sends the last byte and resolves with { status, body }.
 */
export function openSlowPost(base, pathname, body, token) {
  const { port } = new URL(base);
  const data = Buffer.from(JSON.stringify(body));
  let req;
  const done = new Promise((resolve, reject) => {
    req = http.request({
      host: "127.0.0.1", port, path: pathname, method: "POST",
      headers: { "content-type": "application/json", "content-length": data.length, authorization: `Bearer ${token}` },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || "null") }));
    });
    req.on("error", reject);
    req.write(data.subarray(0, data.length - 1));
  });
  return async () => { req.end(data.subarray(data.length - 1)); return done; };
}

export const tick = (ms = 150) => new Promise(r => setTimeout(r, ms));
