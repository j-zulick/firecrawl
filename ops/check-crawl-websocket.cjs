// Checks the crawl status address over WebSocket, from inside the api container:
//   docker compose exec -T api node - CRAWL_ID < ops/check-crawl-websocket.cjs
const id = process.argv[2];
const base = `ws://127.0.0.1:${process.env.PORT || 3002}/v2/crawl/`;

function open(jobId) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const ws = new WebSocket(base + jobId, {
      headers: { Authorization: "Bearer fc-selfhost" },
    });
    const timer = setTimeout(() => reject(new Error("no close in 30 s")), 30000);
    ws.onmessage = m => messages.push(JSON.parse(m.data));
    ws.onclose = e => {
      clearTimeout(timer);
      resolve({ messages, code: e.code });
    };
  });
}

(async () => {
  const done = await open(id);
  const c = done.messages.find(m => m.type === "catchup");
  if (c?.data?.status !== "completed" || !c.data.data?.[0]?.markdown)
    throw new Error("no finished crawl: " + JSON.stringify(done).slice(0, 300));
  const none = await open("00000000-0000-7000-8000-000000000000");
  if (none.code !== 1008 || none.messages.length)
    throw new Error("unknown crawl: " + JSON.stringify(none).slice(0, 300));
  console.log(`PASS  WebSocket: ${c.data.data.length} pages, close ${done.code}; unknown crawl closed with 1008`);
})().catch(e => {
  console.log("FAIL  WebSocket:", e.message);
  process.exit(1);
});
