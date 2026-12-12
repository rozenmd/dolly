import { parsePublicId, sessionObjectName, type PublicSessionId } from "../src/session-id";

export function asPublicId(text: string): PublicSessionId {
  const id = parsePublicId(text);

  if (id === undefined) throw new Error(`not a public session id: ${JSON.stringify(text)}`);

  return id;
}

export const sessionObjectNameOf = (text: string) => sessionObjectName(asPublicId(text));
