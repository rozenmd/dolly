
import * as Predicate from "effect/Predicate";
import { OperationError } from "./operations";

export const SHELL_TIMEOUT_DEFAULT_SECONDS = 600;

export const SHELL_TIMEOUT_MAX_SECONDS = 3600;

export const SHELL_OUTPUT_LIMIT = 32_768;

export const SHELL_TIMEOUT_EXIT_CODE = 124;

export class OutputTail {
  private chunks: Uint8Array[] = [];
  private retained = 0;
  private total = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Uint8Array) {
    const kept = chunk.length > this.limit ? chunk.slice(chunk.length - this.limit) : chunk;
    this.total += chunk.length;
    this.chunks.push(kept);
    this.retained += kept.length;

    while (this.chunks.length > 1 && this.retained - this.chunks[0]!.length >= this.limit)
      this.retained -= this.chunks.shift()!.length;
  }

  text() {
    const bytes = new Uint8Array(this.retained);
    let offset = 0;

    for (const chunk of this.chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }

    const tail = bytes.subarray(Math.max(0, bytes.length - this.limit));
    const omitted = this.total - tail.length;
    const text = new TextDecoder().decode(tail);

    return omitted
      ? `[${omitted} earlier bytes omitted]\n${text.replace(/^\uFFFD{1,3}/, "")}`
      : text;
  }
}

type RelayOptions = {
                                                                      
  readonly interval: number;
                                                         
  readonly batch: number;
                                                                                           
  readonly backlog: number;
                                                                                
  readonly drain: number;
};

const RELAY_DEFAULTS: RelayOptions = {
  interval: 250,
  batch: 16_384,
  backlog: 262_144,
  drain: 5_000,
};

export class OutputRelay {
  private buffer = "";
  private skipped = 0;
  private inFlight = 0;
  private failed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private readonly options: RelayOptions;

  constructor(
    private readonly send: (text: string) => void | Promise<void>,
    options: Partial<RelayOptions> = {},
  ) {
    this.options = { ...RELAY_DEFAULTS, ...options };
  }

  push(text: string) {
    if (this.failed || !text) return;

    if (this.inFlight + this.buffer.length + text.length > this.options.backlog) {
      this.skipped += text.length;

      return;
    }

    this.noteSkipped();
    this.buffer += text;

    if (this.buffer.length >= this.options.batch) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), this.options.interval);
  }

  async close() {
    this.noteSkipped();
    this.flush();

    let timer: ReturnType<typeof setTimeout> | undefined;

    await Promise.race([
      this.chain,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.options.drain);
      }),
    ]);
    clearTimeout(timer);
  }

  private noteSkipped() {
    if (!this.skipped) return;

    this.buffer += `\n[${this.skipped} characters of live output skipped]\n`;
    this.skipped = 0;
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;

    if (!this.buffer) return;

    const text = this.buffer;
    this.buffer = "";
    this.inFlight += text.length;

    this.chain = this.chain.then(async () => {
      try {
        if (!this.failed) await this.send(text);
      } catch {
        this.failed = true;
      } finally {
        this.inFlight -= text.length;
      }
    });
  }
}

export type RunCancelled = { readonly cancelled: true };

export const RUN_CANCELLED_MESSAGE = "The command was cancelled";

export const RUN_CANCELLED: RunCancelled = { cancelled: true };

export const isRunCancelled = <A>(outcome: A | RunCancelled): outcome is RunCancelled =>
  Predicate.hasProperty(outcome, "cancelled") && outcome.cancelled === true;

export async function runCancellable<A extends object>(
  sandbox: { cancel(executionId: string): boolean | Promise<boolean> },
  signal: AbortSignal | undefined,
  run: (executionId: string) => Promise<A>,
): Promise<Exclude<A, RunCancelled>> {
  signal?.throwIfAborted();

  const executionId = crypto.randomUUID();

  const cancel = () => {
    Promise.resolve(sandbox.cancel(executionId)).catch(() => {});
  };

  signal?.addEventListener("abort", cancel, { once: true });

  try {
    const outcome = await run(executionId);

    if (isRunCancelled(outcome))
      throw new OperationError({
        operation: "sandbox.run",
        message: RUN_CANCELLED_MESSAGE,
        details: null,
      });

    // SAFETY: isRunCancelled above rejected the one RunCancelled shape A can include.
    return outcome as Exclude<A, RunCancelled>;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export const SHELL_RESULT_MAX_BYTES = 48 * 1024;

const OMITTED = /^\[(\d+) earlier bytes omitted\]\n/;

const byteLength = (text: string) => new TextEncoder().encode(text).length;

const escapedLength = (text: string) => byteLength(JSON.stringify(text)) - 2;

function dropStart(text: string, bytes: number) {
  const marker = OMITTED.exec(text);
  const earlier = marker ? Number(marker[1]) : 0;
  const body = new TextEncoder().encode(marker ? text.slice(marker[0].length) : text);
  const cut = Math.min(body.length, bytes);
  const rest = new TextDecoder().decode(body.subarray(cut)).replace(/^\uFFFD{1,3}/, "");

  return `[${earlier + cut} earlier bytes omitted]\n${rest}`;
}

function fitStream(text: string, budget: number) {
  let fitted = text;

  for (let size = escapedLength(fitted); size > budget; size = escapedLength(fitted)) {
                                                                                            
    const raw = byteLength(fitted);
    fitted = dropStart(fitted, Math.ceil(((size - budget) * raw) / size) + 8);

    if (byteLength(fitted) >= raw) break;
  }

  return fitted;
}

export function serializeShellResult<
  R extends { readonly stdout: string; readonly stderr: string },
>(result: R, maxBytes = SHELL_RESULT_MAX_BYTES) {
  const whole = JSON.stringify(result);

  if (byteLength(whole) <= maxBytes) return whole;

  const room = Math.max(
    0,
    maxBytes - byteLength(JSON.stringify({ ...result, stdout: "", stderr: "" })),
  );

  const stdout = escapedLength(result.stdout);
  const stderr = escapedLength(result.stderr);
  const half = Math.floor(room / 2);
  const stdoutBudget = stdout <= half ? stdout : stderr <= half ? room - stderr : half;

  return JSON.stringify({
    ...result,
    stdout: fitStream(result.stdout, stdoutBudget),
    stderr: fitStream(result.stderr, room - stdoutBudget),
  });
}
