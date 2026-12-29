// The people in the screenshots: AI-generated photos from the dataset "Synthetic Identity Faces" by willalexm (CC BY 4.0).
// Only the photos needed are downloaded, once, into docs/demo-images (ignored by git).
import fs from "node:fs";
import path from "node:path";

const DATASET = "willalexm/synthetic-identity-faces";
const PHOTOS_PER_PERSON = 9;
const INFRARED = ["v20", "v21", "v22"]; // night-vision looks

// Name in the built-in demo → name to show and person in the dataset.
export const CAST = {
  Anna: ["Elena", "b_id1477"],
  Ben: ["Sami", "b_id1471"],
  Clara: ["Ruth", "b_id1490"],
  Mama: ["Mum", "id0028"],
  Papa: ["Dad", "b_id0451"],
  Oma: ["Grandma", "b_id0097"],
  Opa: ["Grandpa", "b_id0075"],
  Lena: ["Lena", "id0529"],
  Jonas: ["Jonas", "b_id1481"],
  Mia: ["Mia", "id0273"],
  Felix: ["Felix", "b_id1448"],
  Sophie: ["Luke", "id0563"],
  Paul: ["Marcus", "b_id0459"],
  Emma: ["Omar", "id0015"],
  Karin: ["Grace", "id0020"],
  Thomas: ["Arjun", "id0515"],
  Sabine: ["Leyla", "id0002"],
  Markus: ["Kenji", "id0260"],
  Noah: ["Noah", "id0271"],
  Lea: ["Nina", "id0518"],
  Elias: ["Ravi", "b_id0100"],
  Hannah: ["Rose", "b_id1452"],
};
export const STRANGERS = ["b_id0031", "id0266"];

// Where these people are in the dataset's test split.
const OFFSETS = [0, 600, 1200, 1800, 2400, 3000, 3600, 4200, 4956, 5056];

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) return res;
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt === 3) throw new Error(`${new URL(url).pathname}: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}
async function rowsAt(offset) {
  const query = new URLSearchParams({ dataset: DATASET, config: "default", split: "test", offset, length: 100 });
  const { rows } = await (await get(`https://datasets-server.huggingface.co/rows?${query}`)).json();
  return rows.map((r) => r.row);
}

// Square around eyes, nose and mouth, with some hair and neck.
function faceBox(landmarks, { width, height }) {
  const xs = landmarks.filter((_, i) => i % 2 === 0),
    ys = landmarks.filter((_, i) => i % 2 === 1);
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const x = mean(xs),
    y = mean(ys);
  const spread = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 90);
  const half = Math.min(spread * 1.75, x, y, width - x, height - y);
  return [x - half, y - half, 2 * half, 2 * half].map(Math.round);
}

// Returns person → [{file, size, box}].
export async function loadImages(dir) {
  const index = path.join(dir, "index.json");
  if (fs.existsSync(index)) return JSON.parse(fs.readFileSync(index, "utf8"));
  console.log(`Downloading sample photos to ${dir} …`);
  const wanted = [...Object.values(CAST).map(([, person]) => person), ...STRANGERS];
  const rows = (await Promise.all(OFFSETS.map(rowsAt))).flat();
  const people = {},
    downloads = [];
  for (const person of wanted) {
    const photos = new Map(
      rows.filter((r) => r.identity === person && !INFRARED.includes(r.var)).map((r) => [r.var, r]),
    );
    const best = [...photos.values()].sort(
      (a, b) => b.is_base - a.is_base || b.id_cosine_to_base - a.id_cosine_to_base,
    );
    if (best.length < PHOTOS_PER_PERSON)
      throw new Error(`Only ${best.length} photos of ${person} found; has the dataset changed?`);
    people[person] = best.slice(0, PHOTOS_PER_PERSON).map((r, i) => {
      const size = { width: r.image.width, height: r.image.height },
        file = `${person}-${i}.jpg`;
      downloads.push([r.image.src, file]);
      return { file, size, box: faceBox(r.landmarks, size) };
    });
  }
  fs.mkdirSync(dir, { recursive: true });
  const worker = async () => {
    for (let next; (next = downloads.pop());) {
      fs.writeFileSync(path.join(dir, next[1]), Buffer.from(await (await get(next[0])).arrayBuffer()));
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  fs.writeFileSync(index, JSON.stringify(people)); // last, so an interrupted download starts over
  return people;
}
