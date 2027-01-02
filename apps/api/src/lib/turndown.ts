import { Worker } from "node:worker_threads";
import { config } from "../config";
import { ScrapeJobTimeoutError } from "./error";

// Turndown runs without a pause, so a slow page would stop everything else in
// the process, and nothing inside the same thread could end it. It gets a
// thread of its own: one per process, as only one page at a time was converted
// before too. All processes share the container's memory and CPUs.
const MAX_WAITING = 200;
// All waiting pages together, in characters.
const MAX_WAITING_SIZE = 200_000_000;
const MEMORY_LIMIT_MB = 512;

// Plain JavaScript, so that it runs the same from source and from dist.
const WORKER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const TurndownService = require(workerData.turndown);
const { gfm } = require(workerData.gfm);

function convert(html) {
  const service = new TurndownService();
  service.addRule("inlineLink", {
    filter: (node, options) =>
      options.linkStyle === "inlined" &&
      node.nodeName === "A" &&
      node.getAttribute("href"),
    replacement: (content, node) => {
      const href = node.getAttribute("href").trim();
      const title = node.title ? ' "' + node.title + '"' : "";
      return "[" + content.trim() + "](" + href + title + ")\\n";
    },
  });
  service.use(gfm);
  return service.turndown(html);
}

parentPort.on("message", ({ id, html }) => {
  let answer;
  try {
    answer = { id, markdown: convert(html) };
  } catch (error) {
    answer = { id, error: String(error) };
  }
  parentPort.postMessage(answer);
});
`;

type Answer = { id: number; markdown?: string; error?: string };

type Page = {
  id: number;
  html: string;
  timer?: NodeJS.Timeout;
  resolve: (markdown: string) => void;
  reject: (error: Error) => void;
};

/** The reason is for the log only. */
export function markdownTimeoutError(
  reason = "over the time limit",
): ScrapeJobTimeoutError {
  const error = new ScrapeJobTimeoutError(
    "The page could not be converted to Markdown in time. Either its HTML is too complex, or the server is still busy with other such pages. A longer timeout does not help. Try again later, or request the html or rawHtml format instead.",
  );
  error.cause = reason;
  return error;
}

let worker: Worker | undefined;
let stopping = false;
let current: Page | undefined;
let lastId = 0;
const waiting: Page[] = [];
let waitingSize = 0;

/**
 * Converts a page in the turndown thread. Rejects with ScrapeJobTimeoutError
 * when the conversion takes longer than MARKDOWN_TIME_LIMIT_MS or needs too
 * much memory, or when the page waited three times as long for its turn.
 */
export function turndown(html: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (
      waiting.length >= MAX_WAITING ||
      (waiting.length > 0 && waitingSize + html.length > MAX_WAITING_SIZE)
    ) {
      reject(markdownTimeoutError("too many pages waiting"));
      return;
    }
    const page: Page = { id: ++lastId, html, resolve, reject };
    page.timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(page), 1);
      waitingSize -= html.length;
      reject(markdownTimeoutError("waited too long for its turn"));
    }, config.MARKDOWN_TIME_LIMIT_MS * 3);
    waiting.push(page);
    waitingSize += html.length;
    convertNext();
  });
}

function convertNext() {
  if (current || stopping) return;
  const page = waiting.shift();
  if (!page) {
    // An idle thread must not keep the process alive.
    worker?.unref();
    return;
  }
  clearTimeout(page.timer);
  waitingSize -= page.html.length;
  current = page;

  try {
    worker ??= startWorker();
    worker.ref();
    worker.postMessage({ id: page.id, html: page.html });
  } catch (error) {
    void worker?.terminate();
    worker = undefined;
    settle(error as Error);
    return;
  }
  page.timer = setTimeout(() => stopWorker(), config.MARKDOWN_TIME_LIMIT_MS);
}

/** Ends the page being converted and goes on with the next one. */
function settle(result: string | Error) {
  const page = current;
  current = undefined;
  if (page) {
    clearTimeout(page.timer);
    if (typeof result === "string") page.resolve(result);
    else page.reject(result);
  }
  // Not at once: a thread that cannot start would nest one call per page.
  setImmediate(convertNext);
}

function startWorker(): Worker {
  const started = new Worker(WORKER_CODE, {
    eval: true,
    // No loaders and no secrets of this process.
    execArgv: [],
    env: {},
    resourceLimits: { maxOldGenerationSizeMb: MEMORY_LIMIT_MB },
    workerData: {
      turndown: require.resolve("turndown"),
      gfm: require.resolve("joplin-turndown-plugin-gfm"),
    },
  });

  const died = (error: Error) => {
    // Stopped on purpose, or already handled by an earlier event.
    if (worker !== started) return;
    worker = undefined;
    settle(
      (error as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY"
        ? markdownTimeoutError("out of memory")
        : error,
    );
  };
  started.on("message", (answer: Answer) => {
    // A late answer must never reach another page.
    if (worker !== started || answer.id !== current?.id) return;
    settle(answer.markdown ?? new Error(answer.error));
  });
  started.on("error", died);
  started.on("messageerror", died);
  started.on("exit", code =>
    died(new Error(`The turndown thread ended with code ${code}`)),
  );
  return started;
}

/** The page is over the limit: end its thread, then start with a new one. */
function stopWorker() {
  const old = worker;
  worker = undefined;
  stopping = true;
  settle(markdownTimeoutError());
  void Promise.resolve(old?.terminate()).finally(() => {
    stopping = false;
    convertNext();
  });
}
