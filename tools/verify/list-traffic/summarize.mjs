                                                                        
import { readFile } from "node:fs/promises";

const events = JSON.parse(await readFile(process.argv[2], "utf8"));

for (const phase of new Set(events.map((e) => e.phase))) {
  const group = events.filter((e) => e.phase === phase);
  const byPath = {};
  const byFrame = {};

  for (const e of group) {
    if (e.method) {
      const key = `${e.method} ${e.path.replace(/\/sessions\/[^/]+\/row/, "/sessions/:id/row")} ${e.status}`;
      const row = (byPath[key] ??= { count: 0, bytes: 0, conditional: 0 });
      row.count++;
      row.bytes += e.bytes;
      row.conditional += Number(!!e.validator);
    } else if (e.frame) {
      const frame = JSON.parse(e.frame);
      const key = Object.keys(frame).sort().join(",");
      const row = (byFrame[key] ??= { count: 0, bytes: 0 });
      row.count++;
      row.bytes += e.bytes;
    }
  }

  console.log(phase, JSON.stringify({ byPath, byFrame }));
}
