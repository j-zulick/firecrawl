import { vi } from "vitest";

vi.mock("./engines", async importOriginal => ({
  ...(await importOriginal<typeof import("./engines")>()),
  buildFallbackList: vi.fn(async () => [
    { engine: "fetch", unsupportedFeatures: new Set() },
    { engine: "playwright", unsupportedFeatures: new Set() },
  ]),
  scrapeURLWithEngine: vi.fn(async (meta: { url: string }) => ({
    url: meta.url,
    html: "<p>page</p>",
    statusCode: 200,
    proxyUsed: "basic",
  })),
}));

vi.mock("../../lib/html-to-markdown", () => ({ parseMarkdown: vi.fn() }));

import type { Mock } from "vitest";
import { config } from "../../config";
config.ENV = "test";

import { scrapeURL } from ".";
import { scrapeOptions } from "../../controllers/v2/types";
import { CostTracking } from "../../lib/cost-tracking";
import { ScrapeJobTimeoutError } from "../../lib/error";
import { parseMarkdown } from "../../lib/html-to-markdown";
import { scrapeURLWithEngine } from "./engines";

const scrape = () =>
  scrapeURL(
    "test:markdown-time-limit",
    "https://example.com",
    scrapeOptions.parse({ formats: ["markdown"] }),
    { teamId: "test", orgId: null },
    new CostTracking(),
  );

describe("a page over the Markdown time limit", () => {
  beforeEach(() => {
    (scrapeURLWithEngine as Mock).mockClear();
    (parseMarkdown as Mock).mockReset();
  });

  it("ends the scrape with its own error and tries no other engine", async () => {
    const error = new ScrapeJobTimeoutError("too complex");
    (parseMarkdown as Mock).mockRejectedValue(error);

    const out = await scrape();

    expect(out.success).toBe(false);
    expect((out as { error: unknown }).error).toBe(error);
    expect(scrapeURLWithEngine).toHaveBeenCalledTimes(1);
  });

  it("still tries the next engine after another conversion error", async () => {
    (parseMarkdown as Mock).mockRejectedValueOnce(new Error("other"));
    (parseMarkdown as Mock).mockResolvedValue("page");

    const out = await scrape();

    expect(out.success).toBe(true);
    expect(scrapeURLWithEngine).toHaveBeenCalledTimes(2);
  });
});
