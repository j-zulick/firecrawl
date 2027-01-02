import koffi from "koffi";
import { config } from "../config";
import { logger } from "./logger";
import type { Logger } from "winston";
import { stat } from "fs/promises";
import { HTML_TO_MARKDOWN_PATH } from "../natives";
import { convertHTMLToMarkdownWithHttpService } from "./html-to-markdown-client";
import { postProcessMarkdown } from "@mendable/firecrawl-rs";
import { ScrapeJobTimeoutError } from "./error";
import { markdownTimeoutError, turndown } from "./turndown";

class GoMarkdownConverter {
  private static instance: GoMarkdownConverter;
  private convert: any;
  private abandoned: any;
  private free: any;

  private constructor() {
    // koffi refuses more calls at once than this; the default is 64.
    koffi.config({ max_async_calls: 256 });
    const lib = koffi.load(HTML_TO_MARKDOWN_PATH);
    this.free = lib.func("FreeCString", "void", ["string"]);
    const cstn = "CString:" + crypto.randomUUID();
    const freedResultString = koffi.disposable(cstn, "string", this.free);
    this.convert = lib.func("ConvertHTMLToMarkdown", freedResultString, [
      "string",
      "int",
    ]);
    this.abandoned = lib.func("AbandonedConversions", "int", []);
  }

  public static async getInstance(): Promise<GoMarkdownConverter> {
    if (!GoMarkdownConverter.instance) {
      try {
        await stat(HTML_TO_MARKDOWN_PATH);
      } catch (_) {
        throw Error("Go shared library not found");
      }
      GoMarkdownConverter.instance = new GoMarkdownConverter();
    }
    return GoMarkdownConverter.instance;
  }

  /** null: over the time limit, or too many earlier pages over it still run. */
  public async convertHTMLToMarkdown(
    html: string,
    limitMs: number,
  ): Promise<string | null> {
    return new Promise<string | null>((resolve, reject) => {
      this.convert.async(html, limitMs, (err: Error, res: string | null) => {
        if (err) {
          reject(err);
        } else {
          resolve(res);
        }
      });
    });
  }

  /** Conversions over the time limit that are still running. */
  public abandonedConversions(): number {
    return this.abandoned();
  }
}

export async function parseMarkdown(
  html: string | null | undefined,
  context?: {
    logger?: Logger;
    requestId?: string;
    zeroDataRetention?: boolean;
  },
): Promise<string> {
  if (!html) {
    return "";
  }

  const contextLogger = context?.logger || logger;
  const requestId = context?.requestId;
  const zeroDataRetention = context?.zeroDataRetention === true;

  // Try HTTP service first if enabled
  if (config.HTML_TO_MARKDOWN_SERVICE_URL) {
    try {
      let markdownContent = await convertHTMLToMarkdownWithHttpService(html, {
        logger: contextLogger,
        requestId,
        zeroDataRetention,
      });
      markdownContent = await postProcessMarkdown(markdownContent);
      return markdownContent;
    } catch (error) {
      contextLogger.error(
        "Error converting HTML to Markdown with HTTP service, falling back to original parser",
        { error },
      );
    }
  }

  try {
    if (config.USE_GO_MARKDOWN_PARSER) {
      const converter = await GoMarkdownConverter.getInstance();
      const markdownContent = await converter.convertHTMLToMarkdown(
        html,
        config.MARKDOWN_TIME_LIMIT_MS,
      );
      if (markdownContent === null) {
        contextLogger.warn("HTML to Markdown conversion over the time limit", {
          htmlSize: html.length,
          limitMs: config.MARKDOWN_TIME_LIMIT_MS,
          stillRunning: converter.abandonedConversions(),
        });
        throw markdownTimeoutError();
      }
      return await postProcessMarkdown(markdownContent);
    }
  } catch (error) {
    // Not to the fallback below: such a page would be too slow there too.
    if (error instanceof ScrapeJobTimeoutError) {
      throw error;
    }
    if (
      !(error instanceof Error) ||
      error.message !== "Go shared library not found"
    ) {
      contextLogger.error(
        `Error converting HTML to Markdown with Go parser: ${error}`,
      );
    } else {
      contextLogger.warn(
        "Tried to use Go parser, but it doesn't exist in the file system.",
        { HTML_TO_MARKDOWN_PATH },
      );
    }
  }

  // Turndown, if the Go parser fails or is not enabled
  try {
    return await postProcessMarkdown(await turndown(html));
  } catch (error) {
    if (error instanceof ScrapeJobTimeoutError) {
      contextLogger.warn("HTML to Markdown conversion given up", {
        reason: error.cause,
        htmlSize: html.length,
        limitMs: config.MARKDOWN_TIME_LIMIT_MS,
      });
      throw error;
    }
    contextLogger.error("Error converting HTML to Markdown", { error });
    return ""; // Optionally return an empty string or handle the error as needed
  }
}

function processMultiLineLinks(markdownContent: string): string {
  let insideLinkContent = false;
  let newMarkdownContent = "";
  let linkOpenCount = 0;
  for (let i = 0; i < markdownContent.length; i++) {
    const char = markdownContent[i];

    if (char == "[") {
      linkOpenCount++;
    } else if (char == "]") {
      linkOpenCount = Math.max(0, linkOpenCount - 1);
    }
    insideLinkContent = linkOpenCount > 0;

    if (insideLinkContent && char == "\n") {
      newMarkdownContent += "\\" + "\n";
    } else {
      newMarkdownContent += char;
    }
  }
  return newMarkdownContent;
}

function removeSkipToContentLinks(markdownContent: string): string {
  // Remove [Skip to Content](#page) and [Skip to content](#skip)
  const newMarkdownContent = markdownContent.replace(
    /\[Skip to Content\]\(#[^\)]*\)/gi,
    "",
  );
  return newMarkdownContent;
}
