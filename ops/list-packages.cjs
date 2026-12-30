// Lists the Node packages inside an image, one "place name version" per line. Read-only.
//   docker run --rm -i --network none --entrypoint node IMAGE - < ops/list-packages.cjs
// Exits 1 when it finds fewer than 20 packages under /app or /usr/src/app, so an
// empty answer is never taken for a clean one.
const fs = require("fs");
const path = require("path");
const found = new Set();
const seen = new Set();
let app = 0;

function walk(dir, place) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  let entries;
  try {
    entries = fs.readdirSync(real, { withFileTypes: true });
  } catch {
    return;
  }
  const parent = path.dirname(real);
  if (
    path.basename(parent) === "node_modules" ||
    (path.basename(parent).startsWith("@") &&
      path.basename(path.dirname(parent)) === "node_modules")
  ) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(real, "package.json")));
      if (p.name && p.version)
        found.add(`${place} ${p.name} ${p.version.replace(/^v/, "")}`);
    } catch {}
  }
  for (const e of entries)
    if (e.isDirectory() || e.isSymbolicLink())
      walk(path.join(real, e.name), place);
}

walk("/app/node_modules", "app");
walk("/usr/src/app/node_modules", "app");
app = found.size;
walk("/usr/local/lib/node_modules", "node-image");
walk("/pnpm", "pnpm");
console.log([...found].sort().join("\n"));
if (app < 20) {
  console.error(`only ${app} packages found, the list is not usable`);
  process.exit(1);
}
