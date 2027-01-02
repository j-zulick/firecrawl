import { existsSync } from "fs";
import { stat } from "fs/promises";
import { config } from "../../config";
import { HTML_TO_MARKDOWN_PATH } from "../../natives";
import {
  deserializeTransportableError,
  serializeTransportableError,
} from "../error-serde";
import { ScrapeJobTimeoutError } from "../error";
import { parseMarkdown } from "../html-to-markdown";

describe("parseMarkdown", () => {
  it("should correctly convert simple HTML to Markdown", async () => {
    const html = "<p>Hello, world!</p>";
    const expectedMarkdown = "Hello, world!";
    await expect(parseMarkdown(html)).resolves.toBe(expectedMarkdown);
  });

  it("should convert complex HTML with nested elements to Markdown", async () => {
    const html =
      "<div><p>Hello <strong>bold</strong> world!</p><ul><li>List item</li></ul></div>";
    const expectedMarkdown = "Hello **bold** world!\n\n- List item";
    await expect(parseMarkdown(html)).resolves.toBe(expectedMarkdown);
  });

  it("should return empty string when input is empty", async () => {
    const html = "";
    const expectedMarkdown = "";
    await expect(parseMarkdown(html)).resolves.toBe(expectedMarkdown);
  });

  it("should handle null input gracefully", async () => {
    const html = null;
    const expectedMarkdown = "";
    await expect(parseMarkdown(html)).resolves.toBe(expectedMarkdown);
  });

  it("should handle various types of invalid HTML gracefully", async () => {
    const invalidHtmls = [
      { html: "<html><p>Unclosed tag", expected: "Unclosed tag" },
      {
        html: "<div><span>Missing closing div",
        expected: "Missing closing div",
      },
      {
        html: "<p><strong>Wrong nesting</em></strong></p>",
        expected: "**Wrong nesting**",
      },
      {
        html: '<a href="http://example.com">Link without closing tag',
        expected: "[Link without closing tag](http://example.com)",
      },
    ];

    for (const { html, expected } of invalidHtmls) {
      await expect(parseMarkdown(html)).resolves.toBe(expected);
    }
  });
});

describe("large tables without the Go parser", () => {
  const before = config.USE_GO_MARKDOWN_PARSER;
  beforeAll(() => {
    config.USE_GO_MARKDOWN_PARSER = false;
  });
  afterAll(() => {
    config.USE_GO_MARKDOWN_PARSER = before;
  });

  // Took over a minute and blocked the event loop: every cell walked the whole
  // table. See patches/joplin-turndown-plugin-gfm@1.0.12.patch.
  it("converts 5,000 rows quickly", async () => {
    const rows = Array.from(
      { length: 5000 },
      (_, i) => `<tr><td>a${i}</td><td>b${i}</td></tr>`,
    ).join("");
    const start = Date.now();
    const markdown = await parseMarkdown(`<table>${rows}</table>`);
    expect(Date.now() - start).toBeLessThan(3000);
    expect(markdown.split("\n")).toHaveLength(5002);
    expect(markdown).toContain("| a4999 | b4999 |");
  });
});

describe.skipIf(!existsSync(HTML_TO_MARKDOWN_PATH))(
  "time limit of the Go parser",
  () => {
    const before = {
      USE_GO_MARKDOWN_PARSER: config.USE_GO_MARKDOWN_PARSER,
      MARKDOWN_TIME_LIMIT_MS: config.MARKDOWN_TIME_LIMIT_MS,
    };
    beforeEach(() => {
      config.USE_GO_MARKDOWN_PARSER = true;
      config.MARKDOWN_TIME_LIMIT_MS = 100;
    });
    afterAll(() => {
      Object.assign(config, before);
    });

    // Parsing grows with the square of the number of tags: about 20 s.
    const slowToParse =
      Array.from({ length: 16000 }, (_, i) => `<body a${i}=1>`).join("") +
      "<p>end</p>";
    // Quick to parse, slow after it, where nothing can stop it: some seconds.
    const slowAfterParsing =
      "<blockquote>".repeat(300) + "<p>a</p>".repeat(1500);

    const errorOf = async (html: string) => {
      const start = Date.now();
      const error = await parseMarkdown(html).then(
        () => undefined,
        (e: unknown) => e,
      );
      return { error, ms: Date.now() - start };
    };
    const normal = async () => {
      config.MARKDOWN_TIME_LIMIT_MS = 5000;
      return parseMarkdown("<p>normal</p>");
    };

    it("stops with a time-out error and does not use the fallback", async () => {
      const { error, ms } = await errorOf(slowToParse);
      expect(error).toBeInstanceOf(ScrapeJobTimeoutError);
      expect((error as Error).message).toContain("too complex");
      expect(ms).toBeLessThan(1500);

      const revived = deserializeTransportableError(
        serializeTransportableError(error as ScrapeJobTimeoutError),
      );
      expect(revived).toBeInstanceOf(ScrapeJobTimeoutError);
      expect(revived!.message).toBe((error as Error).message);
    });

    it("frees the worker threads for other work", async () => {
      await Promise.all(Array.from({ length: 8 }, () => errorOf(slowToParse)));
      const start = Date.now();
      await stat(HTML_TO_MARKDOWN_PATH);
      expect(await normal()).toBe("normal");
      expect(Date.now() - start).toBeLessThan(1000);
    });

    it("refuses pages while too many old ones run, then works again", async () => {
      config.MARKDOWN_TIME_LIMIT_MS = 300;
      const results = await Promise.all(
        Array.from({ length: 16 }, () => errorOf(slowAfterParsing)),
      );
      for (const { error } of results) {
        expect(error).toBeInstanceOf(ScrapeJobTimeoutError);
      }
      await expect(normal()).rejects.toBeInstanceOf(ScrapeJobTimeoutError);

      await vi.waitFor(async () => expect(await normal()).toBe("normal"), {
        timeout: 90_000,
        interval: 250,
      });
    });

    it("takes 200 pages at once without the fallback", async () => {
      config.MARKDOWN_TIME_LIMIT_MS = 20_000;
      const results = await Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          parseMarkdown(`<ul><li>${i}</li></ul>`),
        ),
      );
      // Turndown writes "*   0".
      expect(results).toEqual(results.map((_, i) => `- ${i}`));
    });

    it("keeps the empty result of a page nested too deep", async () => {
      config.MARKDOWN_TIME_LIMIT_MS = 5000;
      expect(await parseMarkdown("<div>".repeat(600) + "x")).toBe("");
    });
  },
);
