
const LABEL = /^\[(Worker report|Message from session) ([^\s:\]]+)(?:: (failed))?\]\n\n/;

const EVIDENCE = "\n\n— evidence for `";

export type SessionMessage =
  | {
      kind: "report";
                                              
      session: string;
                                                                    
      failed: boolean;
                                                          
      text: string;
                                                                          
      evidence: string;
    }
  | { kind: "message"; session: string; text: string };

export function workerReportMessage(input: { child: string; message: string; evidence: string }) {
  return [
    `[Worker report ${input.child}]`,
    `Worker session \`${input.child}\`, which you spawned, reported back with send_to_session. It is a message from that session, not from the user.`,
    input.message.trim(),
    input.evidence.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function workerFailureMessage(input: { child: string; error: string; evidence: string }) {
  return [
    `[Worker report ${input.child}: failed]`,
    [
      `Worker task \`${input.child}\` ended in error without reporting back.`,
      `error: ${input.error.slice(0, 300)}`,
      `Inspect with task_status("${input.child}"), or resume it with send_to_session.`,
    ].join("\n"),
    input.evidence.trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function sessionNoticeMessage(input: { from: string; relation: string; message: string }) {
  return [
    `[Message from session ${input.from}]`,
    `${input.relation} \`${input.from}\` sent this with send_to_session. It is a message from that session, not from the user.`,
    input.message.trim(),
  ].join("\n\n");
}

export function parseSessionMessage(text: string): SessionMessage | undefined {
  const match = LABEL.exec(text);

  if (!match) return undefined;

  const session = match[2] ?? "";
                                                                                     
  const body = text.slice(match[0].length);
  const start = body.indexOf("\n\n");
  const words = start < 0 ? "" : body.slice(start + 2);

  if (match[1] === "Message from session") return { kind: "message", session, text: words };

  const failed = match[3] === "failed";
                                                                  
  const content = failed ? body : words;
  const evidence = content.lastIndexOf(EVIDENCE);

  return {
    kind: "report",
    session,
    failed,
    text: (evidence < 0 ? content : content.slice(0, evidence)).trim(),
    evidence: evidence < 0 ? "" : content.slice(evidence + 2).trim(),
  };
}
