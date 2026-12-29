// Stands between the browser and `easy-ente -demo`: passes everything on, but shows the sample photos and their names
// in place of the demo's coloured squares.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CAST, STRANGERS } from "./images.mjs";

const hash = (text) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const pick = (list, key) => list[hash(key) % list.length];
const personOf = (demoName) => CAST[demoName]?.[1] ?? STRANGERS[0];

export function startProxy({ port, demoPort, images, dir }) {
  const faceOwner = new Map(); // face ID → person
  const photoGroup = new Map(); // photo ID → key shared by the copies of one photo

  // The demo's answers say whose face is whose.
  function learn(answer) {
    for (const p of [...(answer.people ?? []), ...(answer.nodes ?? [])])
      faceOwner.set(p.avatarFaceID, personOf(p.name));
    for (const row of answer.rows ?? (answer.row ? [answer.row] : [])) {
      const best = row.suggestions?.[0];
      const owner = best?.probability > 0.25 ? personOf(best.name) : pick(STRANGERS, row.key);
      for (const face of row.faceIDs) faceOwner.set(face, owner);
      for (const s of row.suggestions ?? []) if (s.bestFaceID) faceOwner.set(s.bestFaceID, personOf(s.name));
    }
    for (const group of answer.groups ?? []) {
      for (const file of group.files) photoGroup.set(String(file.id), String(group.files[0].id));
    }
  }
  const rename = (text) =>
    text
      .replace(/"name":"([^"]+)"/g, (all, name) => (CAST[name] ? `"name":"${CAST[name][0]}"` : all))
      .replace('"email":"demo"', '"email":"you@example.com"');

  function sendPhoto(res, key) {
    const photo = pick(images[pick(Object.keys(images), key)], `${key}x`);
    res.writeHead(200, { "content-type": "image/jpeg" }).end(fs.readFileSync(path.join(dir, photo.file)));
  }
  // The crop is an SVG that shows only the face, so no image library is needed.
  function sendFace(res, id) {
    const { file, size, box } = pick(images[faceOwner.get(id) ?? pick(Object.keys(images), id)], id);
    const data = fs.readFileSync(path.join(dir, file)).toString("base64");
    res
      .writeHead(200, { "content-type": "image/svg+xml" })
      .end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="${box.join(" ")}">` +
          `<image href="data:image/jpeg;base64,${data}" width="${size.width}" height="${size.height}"/></svg>`,
      );
  }

  function forward(req, res) {
    const headers = { ...req.headers, host: `127.0.0.1:${demoPort}` };
    delete headers["accept-encoding"];
    const options = { host: "127.0.0.1", port: demoPort, path: req.url, method: req.method, headers };
    const upstream = http.request(options, async (answer) => {
      let body = Buffer.concat(await answer.toArray());
      if (/json/.test(answer.headers["content-type"])) {
        learn(JSON.parse(body));
        body = Buffer.from(rename(String(body)));
      }
      res.writeHead(answer.statusCode, { "content-type": answer.headers["content-type"] ?? "" }).end(body);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  }

  const server = http.createServer((req, res) => {
    const [, kind, id] = /^\/api\/(face|thumb|original)\/([^?]+)/.exec(req.url) ?? [];
    if (kind === "face") sendFace(res, decodeURIComponent(id));
    else if (kind) sendPhoto(res, photoGroup.get(id) ?? id);
    else forward(req, res);
  });
  return new Promise((resolve, reject) => server.on("error", reject).listen(port, "127.0.0.1", () => resolve(server)));
}
