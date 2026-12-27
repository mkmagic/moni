/**
 * Turns a worker's safe failure code into something a person can act on.
 *
 * Workers deliberately surface opaque codes so a provider's own error text can
 * never carry credentials or portfolio data into a log or a page. That leaves
 * the code as the only signal, so the mapping to advice lives here — shared by
 * the connections list and the investments screen so both say the same thing.
 */

// IBKR's Flex Web Service reports these numerically; the worker prefixes them
// with the request phase (`send_flex_1012`, `retrieve_flex_1019`).
const IBKR_FLEX_CODES: Record<string, string> = {
  "1003": "The broker has no statement available for this query yet. Try again later.",
  "1010":
    "Interactive Brokers no longer supports this legacy query. Recreate it as an Activity Flex Query.",
  "1011": "This Flex Web Service account is inactive. Re-enable it in Client Portal.",
  "1012":
    "Your Flex token has expired. Create a new token in Client Portal and update the credentials for this connection.",
  "1013":
    "Interactive Brokers refused this server's IP address. Update the token's IP restriction in Client Portal.",
  "1014": "This Flex query is invalid. Check the query ID in this connection's credentials.",
  "1015":
    "Your Flex token is invalid. Create a new token in Client Portal and update the credentials for this connection.",
  "1016": "The account behind this Flex query is invalid.",
  "1017": "The broker rejected the reference code for this report. Retry the sync.",
  "1018": "Too many requests have used this Flex token. Wait a few minutes and retry.",
  "1019": "The broker is still generating the statement. Retry in a moment.",
  "1020": "Interactive Brokers could not validate the request. Confirm the token and query ID.",
  "1021": "The broker could not return the statement right now. Retry the sync.",
};

const CODES: Record<string, string> = {
  provider_rejected:
    "The broker rejected the request — most often an expired Flex token. Create a new token in Client Portal and update the credentials for this connection.",
  "provider_rejected:snaptrade":
    "SnapTrade rejected the request — most often because the Consumer Key was rotated or mistyped. Copy the Client ID and Consumer Key again from API Keys in the SnapTrade dashboard and update the credentials for this connection. The setup guide is linked under the connection's login details.",
  send_unexpected_response: "The broker returned an unexpected response. Retry the sync.",
  send_invalid_reference_code: "The broker returned an unusable reference code. Retry the sync.",
  retrieve_unexpected_response:
    "The broker returned an unexpected response while sending the report. Retry the sync.",
  retrieve_attempts_exhausted:
    "The broker did not finish generating the report in time. Retry the sync.",
  redirect_rejected: "The broker redirected the request, which is refused for safety.",
  source_too_large: "The broker's report was larger than Moni will accept.",
  invalid_credentials:
    "This connection's login details are missing or were rejected. Edit it to update them.",
  change_password:
    "The provider wants you to choose a new password. Change it on their website, then update the login details here.",
  login_failed: "The provider refused the login. Check that you can log in on their website.",
  blocked: "The provider blocked the automated login. Try again later.",
  unexpected_response:
    "The provider sent an unexpected reply, often a sign it blocked the automated login. Try again later.",
  login_unknown_response: "The provider refused the login without saying why. Try again later.",
  network_error: "Moni could not connect to the provider. Try again later.",
  timeout: "The provider's website did not respond as expected in time. Retry the sync.",
  browser_launch_failed: "Moni could not start the browser it uses to sync.",
  incomplete_snapshot: "The broker's report was missing data Moni needs to value the account.",
  incomplete_coverage: "The broker's report did not cover every account in the query.",
  "incomplete_coverage:flex_account_information":
    "Your Flex Query is missing the Account Information section. Edit the query in Interactive Brokers and add it with Account ID and Currency. The setup guide is linked under the connection's login details.",
  "incomplete_snapshot:flex_nav_in_base":
    "Your Flex Query is missing the Net Asset Value (NAV) in Base section. Edit the query in Interactive Brokers and add it. The setup guide is linked under the connection's login details.",
  "incomplete_snapshot:flex_positions_and_cash":
    "Your Flex Query returned no holdings or cash for an account that has value. Check it includes Open Positions and Cash Report with Currency Breakout ticked. The setup guide is linked under the connection's login details.",
  "incomplete_coverage:snaptrade_no_accounts":
    "No brokerage is linked to your SnapTrade account yet. In the SnapTrade dashboard, click Connect another account, choose Read-only, link your brokerage, then sync again. The setup guide is linked under the connection's login details.",
  "incomplete_snapshot:snaptrade_initial_sync":
    "SnapTrade is still doing its first sync of a newly linked brokerage. Try again in a few hours.",
  identity_conflict: "The broker's report contradicted itself and was not accepted.",
  unsupported_source_shape: "Moni could not read the broker's report format.",
  unvalued_position: "The broker reported a holding with no price or value.",
  blank_input: "The statement file was empty.",
  missing_fx: "No Bank of Israel exchange rate was available for the report's dates.",
  invalid_fx: "The Bank of Israel returned an unusable exchange rate.",
  invalid_sync:
    "This sync run no longer matches its connection, so the snapshot was not accepted. Start a new sync.",
  promotion_failed:
    "Moni could not save the snapshot it fetched. The broker's data arrived fine, so retry the sync; if it keeps failing, restart with MONI_SYNC_DIAGNOSTIC=1 to log the underlying fault.",
  source_worker_failed: "The sync did not complete. Retry it.",
  source_worker_start_failed: "Moni could not start the sync. Retry it.",
  // Imported documents. This is the whole failure path for an import, so each
  // one has to say what the person can do about it rather than name the check.
  balance_check_failed:
    "The report's own figures did not add up, so nothing was imported. Check that the file is the complete report and not a partial print.",
  account_type_mismatch:
    "This connection already holds a different kind of account, so the report was not imported. Import it into its own connection.",
  unrecognised_document:
    "That file is not the report this connection expects. Check you picked the right statement.",
  malformed_document:
    "Moni could not read this report's layout, so nothing was imported. It may be a format Moni has not seen yet.",
  unreadable_document:
    "Moni could not open this file. Check it is the original PDF or Excel export and not a re-saved or protected copy.",
  empty_portfolio:
    "That export listed no long-term-savings accounts to import. Check it is the accounts export and that it covers at least one savings account.",
};

/** Returns actionable advice for a failure code, or the raw code when unrecognized. */
export function syncErrorMessage(code: string | null | undefined): string {
  if (!code) return "Last sync failed";
  const trimmed = code.trim();
  const flex = /^(?:send|retrieve)_flex_(\d+)$/.exec(trimmed);
  if (flex) return IBKR_FLEX_CODES[flex[1]] ?? `The broker rejected the request (code ${flex[1]}).`;
  const http = /^(blocked|http)_(\d{3})$/.exec(trimmed);
  if (http)
    return http[1] === "blocked"
      ? `The provider blocked the automated login (HTTP ${http[2]}). Try again later.`
      : `The provider rejected the request (HTTP ${http[2]}). Retry the sync.`;
  // A worker may append which check failed ("balance_check_failed:
  // balance_equation"). That suffix is a diagnostic for the log; the code in
  // front of it is what carries the advice.
  return CODES[trimmed] ?? CODES[trimmed.split(":")[0].trim()] ?? trimmed;
}
