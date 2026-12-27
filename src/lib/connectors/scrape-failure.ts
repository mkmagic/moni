// Turns a failed scrape into a code that is safe to store in `sync_runs.error`.
//
// israeli-bank-scrapers puts the failing request's POST body — national ID,
// card digits — in `errorMessage`. So nothing from the message is ever copied
// into the code except a three-digit HTTP status, and only when the message
// STARTS with one of the library's own fixed sentences. An unanchored match
// could pick digits out of an echoed credential.

const STATUS_MESSAGES = [
  /^Failed to navigate to url \S+, status code: (\d{3})$/,
  /^Automation detected and blocked by server\. Status: (\d{3}),/,
  /^sending a request to the institute server returned with status code (\d{3})$/,
  /^Max API login request failed \((\d{3})\)/,
];

const MESSAGE_CODES: [RegExp, string][] = [
  [/^Max API login (?:bootstrap is unavailable|returned a non-JSON response)/, "blocked"],
  // The bank answered an in-page request with something that is not JSON: a
  // block page, or an empty body.
  [/^fetch(?:Get|Post)WithinPage parse error/, "unexpected_response"],
  [/^unknown error during login$/, "login_unknown_response"],
  [/^net::ERR_/, "network_error"],
  [/^(?:Navigation timeout|Waiting for selector|Waiting failed)/, "timeout"],
  [/^Failed to launch the browser process/, "browser_launch_failed"],
];

const FIXED_CODES = new Set([
  "invalid_credentials",
  "change_password",
  "login_failed",
  "scrape_failed",
  "worker_error",
  ...MESSAGE_CODES.map(([, code]) => code),
]);

/** The only codes a fetcher may report. The parent checks this too, because the
 * fetcher runs untrusted scraper code and could print anything. */
export function isScrapeFailureCode(code: string): boolean {
  return FIXED_CODES.has(code) || /^(?:blocked_(?:403|429)|http_[1-5]\d{2})$/.test(code);
}

export function scrapeFailureCode(errorType?: string, errorMessage?: string): string {
  const type = (errorType ?? "").toLowerCase();
  if (type === "change_password") return "change_password";
  if (type.includes("password") || type.includes("credential")) return "invalid_credentials";
  if (type.includes("login") || type.includes("account")) return "login_failed";

  const message = errorMessage ?? "";
  for (const pattern of STATUS_MESSAGES) {
    const status = pattern.exec(message)?.[1];
    if (!status) continue;
    const code = status === "403" || status === "429" ? `blocked_${status}` : `http_${status}`;
    return isScrapeFailureCode(code) ? code : "scrape_failed";
  }
  for (const [pattern, code] of MESSAGE_CODES) if (pattern.test(message)) return code;
  return type === "timeout" ? "timeout" : "scrape_failed";
}
