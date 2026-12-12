/**
 * Recognising Claude Code's account notices, ported from Open Session's runner-shared.ts (MIT, see
 * third_party/opensession/LICENSE). Claude Code reports some usage limits as an ordinary
 * successful answer ("5-hour limit reached ∙ resets 3am"); the bridge turns those into errors so
 * Dolly's auto-fallback sees a limit instead of a reply.
 */

export function isLimitErrorKind(kind: string | undefined) {
  return kind === "rate_limit" || kind === "billing_error";
}

export function limitErrorMessage(kind: string, text: string) {
  return `Usage limit reached (${kind})${text ? `: ${text}` : ""}`;
}

const SEPARATOR = "[·∙•|-]";

const RESET_STAMP =
  "(?:[a-z]{3,9}\\.? \\d{1,2},? )?\\d{1,2}(?::\\d{2})? ?(?:am|pm)(?: \\([\\w/+:-]{1,40}\\))?";

const ACCOUNT_NOTICES = [
                                                           
  new RegExp(
    `^you['’]ve (?:hit|reached) your [\\w -]{0,30}limit(?: ${SEPARATOR} resets ${RESET_STAMP})?\\.?$`,
  ),
                                        
  new RegExp(`^[\\w -]{0,30}limit (?:reached|hit) ${SEPARATOR} resets ${RESET_STAMP}\\.?$`),
                                               
  /^claude (?:ai )?usage limit reached(?:\|\d+)?\.?$/,
                                                                                                          
  /^you(?:['’]re| are) out of (?:usage )?credits\.(?: run \/usage-credits to keep using [\w .-]{1,30} or \/model to switch models\.)?$/,
                                                                     
  /^claude (?:max|pro) subscription issue\.(?: check your subscription status\.)?$/,
                                                                                    
  new RegExp(
    `^your organization has disabled claude subscription access for claude code(?: ${SEPARATOR} use an anthropic api key instead, or ask your admin to enable access)?\\.?$`,
  ),
];

export function isAccountNotice(text: string) {
  const s = text.trim().toLowerCase();

  return s.length <= 300 && ACCOUNT_NOTICES.some((notice) => notice.test(s));
}
