import * as Schema from "effect/Schema";
import { SessionScope } from "./session-contracts";

/** Only validators minted for this representation can identify a version the caller holds. */
export function listValidators(header: string, scope: SessionScope) {
  const candidates: { version: number; weak: boolean }[] = [];
  let wrongScope = false;

  for (const member of header.split(",")) {
    const tag = /^(W\/)?"(0|[1-9]\d*):([a-z]+)"$/.exec(member.trim());

    if (!tag || !Schema.is(SessionScope)(tag[3])) continue;
    const version = Number(tag[2]);

    if (!Number.isSafeInteger(version)) continue;

    if (tag[3] === scope) candidates.push({ version, weak: !!tag[1] });
    else wrongScope = true;
  }

  return {
    candidates,
    emptyReason: header.trim() === "*" ? "wildcard" : wrongScope ? "wrong_scope" : "malformed",
  };
}

/** Prefer the nearest scoped validator for a signed server-minus-client difference. Never log
 * caller-controlled text (including unknown scopes and opaque tags). */
export function listMiss(
  validators: ReturnType<typeof listValidators>,
  version: number,
  reason?: "race" | "drift" | "expired" | "no_baseline",
) {
  const [first, ...rest] = validators.candidates;

  if (!first) return { reason: validators.emptyReason };

  if (reason) return { reason };

  const nearest = rest.reduce(
    (best, candidate) =>
      Math.abs(version - candidate.version) < Math.abs(version - best.version) ? candidate : best,
    first,
  );

  return {
    reason: "etag_mismatch",
    difference: version - nearest.version,
    weak: nearest.weak,
    clientVersionZero: nearest.version === 0,
  };
}
