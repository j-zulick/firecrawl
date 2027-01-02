import { config } from "../../config";
import { ScrapeJobTimeoutError } from "../error";
import { parseMarkdown } from "../html-to-markdown";
import { turndown } from "../turndown";

// 30 KB, several seconds in turndown.
const slow = "<blockquote>".repeat(480) + "<p>a</p>".repeat(3000);

const settled = async (html: string) => {
  const start = Date.now();
  const result = await turndown(html).catch((e: unknown) => e);
  return { result, ms: Date.now() - start };
};

describe("turndown in its own thread", () => {
  const before = {
    USE_GO_MARKDOWN_PARSER: config.USE_GO_MARKDOWN_PARSER,
    MARKDOWN_TIME_LIMIT_MS: config.MARKDOWN_TIME_LIMIT_MS,
  };
  beforeAll(async () => {
    config.USE_GO_MARKDOWN_PARSER = false;
    // Starts the thread, so that its start is not part of a measurement.
    await turndown("<p>first</p>");
  });
  beforeEach(() => {
    config.MARKDOWN_TIME_LIMIT_MS = 500;
  });
  afterAll(() => {
    Object.assign(config, before);
  });

  it("stops a slow page and keeps the main thread free", async () => {
    let last = Date.now();
    let latest = 0;
    const timer = setInterval(() => {
      latest = Math.max(latest, Date.now() - last - 20);
      last = Date.now();
    }, 20);

    const start = Date.now();
    await expect(parseMarkdown(slow)).rejects.toBeInstanceOf(
      ScrapeJobTimeoutError,
    );
    clearInterval(timer);

    expect(Date.now() - start).toBeLessThan(1500);
    expect(latest).toBeLessThan(200);
  });

  it("gives every page its own result, also around slow ones", async () => {
    const pages = [slow, "1", "2", slow, "3", "4", "5"];
    const results = await Promise.all(
      pages.map(page => settled(page === slow ? slow : `<p>page ${page}</p>`)),
    );
    pages.forEach((page, i) => {
      if (page === slow) {
        expect(results[i].result).toBeInstanceOf(ScrapeJobTimeoutError);
      } else {
        expect(results[i].result).toBe(`page ${page}`);
      }
    });
  });

  it("gives up a page that waits too long, and works again after it", async () => {
    config.MARKDOWN_TIME_LIMIT_MS = 200;
    const slowPages = Array.from({ length: 5 }, () => settled(slow));
    const late = await settled("<p>late</p>");
    expect(late.result).toBeInstanceOf(ScrapeJobTimeoutError);
    expect(late.ms).toBeGreaterThan(550);
    await Promise.all(slowPages);
    config.MARKDOWN_TIME_LIMIT_MS = 2000;
    expect((await settled("<p>next</p>")).result).toBe("next");
  });

  it("limits the size of all waiting pages together", async () => {
    config.MARKDOWN_TIME_LIMIT_MS = 200;
    const big = "a".repeat(150_000_000);
    // Twice: pages that are done must not be counted any more.
    for (let round = 0; round < 2; round++) {
      const slowPages = Array.from({ length: 5 }, () => settled(slow));
      const first = settled(big);
      const second = await settled(big);
      expect(second.ms).toBeLessThan(100);
      expect(second.result).toMatchObject({ cause: "too many pages waiting" });
      expect((await first).result).toMatchObject({
        cause: "waited too long for its turn",
      });
      expect((await slowPages[0]).result).toMatchObject({
        cause: "over the time limit",
      });
      await Promise.all(slowPages);
    }
  });

  it("survives a page nested too deep for turndown", async () => {
    config.MARKDOWN_TIME_LIMIT_MS = 20_000;
    expect(await parseMarkdown("<div>".repeat(12000) + "x")).toBe("");
    expect(await parseMarkdown("<div>".repeat(1000) + "x")).toBe("x");
    expect(await parseMarkdown("<p>next</p>")).toBe("next");
  });

  it("keeps characters that could get lost between threads", async () => {
    config.MARKDOWN_TIME_LIMIT_MS = 5000;
    for (const text of ["\ud800x", "\u0001x", "é😀漢", "a\u00a0b"]) {
      expect(await turndown(`<p>${text}</p>`)).toBe(text);
    }
  });
});
