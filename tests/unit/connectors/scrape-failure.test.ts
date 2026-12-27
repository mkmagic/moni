import { describe, expect, it } from "vitest";
import { isScrapeFailureCode, scrapeFailureCode } from "@/lib/connectors/scrape-failure";
import { syncErrorMessage } from "@/lib/sync-error-message";

const LOGIN = "https://digital.isracard.co.il/personalarea/Login";
const SERVICES = "https://digital.isracard.co.il/services/ProxyRequestHandler.ashx";

// Messages copied from israeli-bank-scrapers 6.13.3 and Puppeteer.
const CASES: [string, string | undefined, string][] = [
  ["GENERIC", `Failed to navigate to url ${LOGIN}, status code: 403`, "blocked_403"],
  ["GENERIC", `Failed to navigate to url ${LOGIN}, status code: 503`, "http_503"],
  [
    "GENERIC",
    `Automation detected and blocked by server. Status: 429, URL: ${SERVICES}. The site is`,
    "blocked_429",
  ],
  ["GENERIC", "Max API login request failed (400)\npost (pptr:evaluate;x:27:37)", "http_400"],
  ["GENERIC", "Max API login bootstrap is unavailable or blocked", "blocked"],
  ["GENERIC", "Max API login returned a non-JSON response or challenge", "blocked"],
  ["GENERIC", "unknown error during login", "login_unknown_response"],
  ["GENERIC", `net::ERR_CONNECTION_RESET at ${LOGIN}`, "network_error"],
  ["GENERIC", "Navigation timeout of 60000 ms exceeded", "timeout"],
  ["GENERIC", "Waiting for selector `.personal-area` failed", "timeout"],
  ["TIMEOUT", "", "timeout"],
  ["GENERIC", "Failed to launch the browser process: Code: 1", "browser_launch_failed"],
  ["INVALID_PASSWORD", undefined, "invalid_credentials"],
  ["CHANGE_PASSWORD", undefined, "change_password"],
  ["ACCOUNT_BLOCKED", undefined, "login_failed"],
  ["GENERIC", "something new", "scrape_failed"],
];

describe("scrapeFailureCode", () => {
  it.each(CASES)("%s / %s -> %s", (type, message, code) => {
    expect(scrapeFailureCode(type, message)).toBe(code);
    // The parent must accept every code the worker can produce.
    expect(isScrapeFailureCode(code)).toBe(true);
  });

  it("never carries credentials echoed in the message", () => {
    // Echoed fields and body deliberately imitate the library's own sentences.
    const message =
      `fetchPostWithinPage parse error: Unexpected token '<', url: ${SERVICES}, ` +
      `data: {"id":"123456782","cardSuffix":"654321"}, extraHeaders: {}, ` +
      `result: Failed to navigate to url x, status code: 123`;
    expect(scrapeFailureCode("GENERIC", message)).toBe("unexpected_response");
  });
});

describe("isScrapeFailureCode", () => {
  it("rejects anything outside the allowlist", () => {
    for (const code of ["http_123456782", "http_999", "blocked_654", "blocked_403 x", "secret", ""])
      expect(isScrapeFailureCode(code)).toBe(false);
  });
});

describe("advice for scrape failures", () => {
  it("explains each new code and keeps the HTTP status visible", () => {
    for (const code of [
      "blocked",
      "unexpected_response",
      "login_unknown_response",
      "network_error",
      "timeout",
      "browser_launch_failed",
      "change_password",
    ])
      expect(syncErrorMessage(code)).not.toBe(code);
    expect(syncErrorMessage("blocked_403")).toMatch(/blocked.*403/);
    expect(syncErrorMessage("http_400")).toMatch(/400/);
  });

  it("does not tell a bank user to fix a Flex token", () => {
    expect(syncErrorMessage("invalid_credentials")).not.toMatch(/Flex/);
  });
});
