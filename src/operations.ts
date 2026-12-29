import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
import { exceptionDetails } from "./diagnostics";

export class OperationError extends Schema.TaggedError<OperationError>()("OperationError", {
  operation: Schema.String,
  message: Schema.String,
  details: Schema.Unknown,
}) {}

export const attempt = <A>(operation: string, run: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      const details = exceptionDetails(cause);

      return new OperationError({ operation, message: details.message, details });
    },
  });

export const toolError = (cause: unknown) => {
  const { message } = exceptionDetails(cause);
  const code = Predicate.hasProperty(cause, "code") ? cause.code : undefined;

  return new Error(
    (Predicate.isString(code) || Predicate.isNumber(code)) && !message.includes(String(code))
      ? `${message} (code ${code})`
      : message,
    { cause },
  );
};

export function isMissingRpcMessage(message: string, method?: string): boolean {
  return method === undefined
    ? message.includes("does not implement the method") || message.includes('does not implement "')
    : message.includes(`does not implement the method "${method}"`) ||
        message.includes(`does not implement "${method}"`);
}

export const rpc = <A>(operation: string, call: () => Promise<A>) =>
  Effect.acquireUseRelease(attempt(operation, call), Effect.succeed, (result) =>
    Effect.sync(() => {
      if (Predicate.hasProperty(result, Symbol.dispose)) {
        const dispose = result[Symbol.dispose];

        if (Predicate.isFunction(dispose)) dispose.call(result);
      }
    }),
  );
