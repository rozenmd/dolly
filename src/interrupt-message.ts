
export const INTERRUPT_NOTE =
  "Delivery note: the user sent this while your previous turn was still " +
  "executing; that turn was interrupted to deliver it. Treat it as a mid-task " +
  "steer — fold it into the work in progress and continue executing in THIS " +
  "turn: pick up any interrupted step that is still needed, act on the new " +
  "message, and keep working until done or genuinely blocked. Do not end the " +
  "turn on a bare acknowledgment or an announcement of what you will do.";

const OPEN = "<interrupt-note>";
const CLOSE = "</interrupt-note>";

export const INTERRUPT_NOTE_BLOCK = `${OPEN}\n${INTERRUPT_NOTE}\n${CLOSE}`;

const TRAILING_NOTE = /\s*<interrupt-note>\n[\s\S]*?\n<\/interrupt-note>\s*$/;

export function interrupts(text: string) {
  return TRAILING_NOTE.test(text);
}

export function stripInterruptNote(text: string) {
  return text.replace(TRAILING_NOTE, "");
}
