#!/usr/bin/env bash
# Checks the two images that handle outside pages: ops/check-runtime-images.sh API_IMAGE BROWSER_IMAGE [NETWORK]
#   * node is the version the Dockerfile names, npm is gone, and no Debian update is waiting
#   * Chromium starts, is the version Playwright names, and is not older than the last critical fix we know of
#   * with NETWORK (where the service playwright-service answers): it renders a page whose text only exists after its script ran
# Needs the network for the list of Debian updates and for the test page. Changes nothing.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd); api=$1; browser=$2; net=${3:-}
OLDEST_CHROMIUM=158.0.8127.107     # Dec 2, 2026: 229 flaws fixed, 21 critical
bad=0
ok() { echo "PASS  $*"; }
no() { echo "FAIL  $*"; bad=1; }

for pair in "$api|apps/api/Dockerfile" "$browser|apps/playwright-service-ts/Dockerfile"; do
  image=${pair%%|*}; file=${pair#*|}
  want=$(sed -n 's/^FROM node:\([0-9.]*\)-slim@.*/\1/p' "$here/$file" | head -1)
  got=$(docker run --rm --network none --entrypoint node "$image" -p process.versions.node)
  if [[ -n $want && $got == "$want" ]]; then ok "$image: node $got"; else no "$image: node $got, the Dockerfile names ${want:-nothing}"; fi
  if docker run --rm --network none --entrypoint sh "$image" -c 'command -v npm npx || ls -d /usr/local/lib/node_modules/npm' >/dev/null 2>&1
  then no "$image: npm is still there"; else ok "$image: no npm"; fi
  if ! out=$(docker run --rm --user 0 --entrypoint sh "$image" -c 'apt-get -o APT::Update::Error-Mode=any update -qq && apt-get -s dist-upgrade'); then no "$image: the Debian updates could not be read"; continue; fi
  waiting=$(grep '^Inst ' <<< "$out" || true)
  if [[ -z $waiting ]]; then ok "$image: no Debian update is waiting"; else no "$image: updates are waiting: $(awk '{print $2}' <<< "$waiting" | tr '\n' ' ')"; fi
done

# The version of the browser that really starts, and the one Playwright's own list names.
got=$(docker run --rm --network none --entrypoint node "$browser" -e '
  const { chromium } = require("playwright");
  chromium.launch({ args: ["--no-sandbox"] }).then(async b => { console.log(b.version()); await b.close(); }, e => { console.error(e.message); process.exit(1); });') || got=""
want=$(docker run --rm --network none --entrypoint node "$browser" -p '
  const p = require("path"), fs = require("fs"); const core = p.dirname(require.resolve("playwright-core/package.json", { paths: [require.resolve("playwright/package.json")] }));
  JSON.parse(fs.readFileSync(core + "/browsers.json")).browsers.find(b => b.name === "chromium").browserVersion')
if [[ -n $got && $got == "$want" ]]; then ok "Chromium $got starts"; else no "Chromium: started '$got', Playwright names '$want'"; fi
lowest=$(printf '%s\n' "$OLDEST_CHROMIUM" "$got" | sort -V | sed -n 1p)
if [[ -n $got && $lowest == "$OLDEST_CHROMIUM" ]]; then ok "Chromium is not older than $OLDEST_CHROMIUM"; else no "Chromium '$got' is older than $OLDEST_CHROMIUM"; fi

if [[ -n $net ]]; then
  if docker run --rm --network "$net" --entrypoint node "$browser" -e '
    fetch("http://playwright-service:3000/scrape", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://quotes.toscrape.com/js/", wait_after_load: 1000, timeout: 60000 }) })
      .then(r => r.json()).then(j => { const n = (String(j.content).match(/class="quote"/g) || []).length; console.log(`status ${j.pageStatusCode}, ${n} quotes`); process.exit(j.pageStatusCode === 200 && n === 10 ? 0 : 1); }, e => { console.log(e.message); process.exit(1); })'
  then ok "the service renders a page made by its script"; else no "the service did not render the test page"; fi
fi
if [[ $bad == 0 ]]; then echo "IMAGES OK"; else echo "IMAGES NOT OK"; exit 1; fi
