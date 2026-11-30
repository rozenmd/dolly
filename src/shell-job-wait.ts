import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineTask, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { shellJobMessage, type CiWaitOutcome } from "./ci-wait-message";
import { shellJobPollDelay, type ShellJobStatus } from "./shell-job";

/**
 * Tells a session when one of its background shell commands ends. It sleeps in Pi's durable task
 * store between looks at the Sandbox, so it survives restarts and Durable Object eviction, and
 * each look keeps the container from idling out under the command (Sandbox.probeJob). The result
 * steers a running turn, as opencode's background notices do, or starts the next one.
 */

type JobWaitInput = {
  readonly sandboxId: string;
  readonly jobId: string;
  readonly command: string;
  readonly createdAt: number;
};

type JobWaitState = { readonly phase: "poll"; readonly polls: number };

type JobWaitResult = { readonly outcome: CiWaitOutcome | "stopped" };

/** How the Worker reads a job: Sandbox.shellJobStatus over RPC. */
export type ShellJobReads = (sandboxId: string, jobId: string) => Promise<ShellJobStatus>;

/** Give up following a job after this long; its supervisor stops it well before. */
const FOLLOW_LIMIT_MS = 3 * 60 * 60 * 1000;

/** Commands shown in a notice's headline are cut to this many characters. */
const HEADLINE_COMMAND = 80;

const fence = (text: string) => `\`\`\`\n${text.replaceAll("```", "``​`")}\n\`\`\``;

/** The notice's outcome, headline and detail for a job that is no longer running. */
export function shellJobNotice(status: ShellJobStatus, command: string) {
  const short =
    command.length > HEADLINE_COMMAND ? `${command.slice(0, HEADLINE_COMMAND - 1)}…` : command;

  const name = `\`${short.replaceAll("`", "'").replaceAll("\n", " ")}\``;

  const seconds =
    status.startedAt && status.finishedAt
      ? Math.max(0, Math.round((status.finishedAt - status.startedAt) / 1000))
      : undefined;

  const took = seconds === undefined ? "" : ` after ${seconds}s`;

  let outcome: CiWaitOutcome;
  let headline: string;

  if (status.state === "lost") {
    outcome = "failed";
    headline = `${name} was lost: the sandbox restarted or was replaced while it ran`;
  } else if (status.timedOut) {
    outcome = "timed_out";
    headline = `${name} was stopped at the background time limit${took}`;
  } else if (status.exitCode === 0) {
    outcome = "passed";
    headline = `${name} exited 0${took}`;
  } else {
    outcome = "failed";
    headline = `${name} exited ${status.exitCode ?? "unknown"}${took}`;
  }

  const lines = [`Background job ${status.id}. Full command:`, fence(command)];

  if (status.stdout) lines.push("End of stdout:", fence(status.stdout));

  if (status.stderr) lines.push("End of stderr:", fence(status.stderr));

  if (!status.stdout && !status.stderr) lines.push("It printed nothing.");

  if (status.outputFiles && status.state !== "lost")
    lines.push(
      `Full output, kept for a day: ${status.outputFiles.stdout} and ${status.outputFiles.stderr}.`,
    );

  return { outcome, headline, detail: lines.join("\n\n") };
}

export function shellJobWaitTask(reads: () => ShellJobReads) {
  return defineTask<JobWaitInput, JobWaitState, JobWaitResult>({
    name: "app.shell-job-wait",
    version: 1,
    initial: () => ({ phase: "poll", polls: 0 }),
    phases: {
      poll: async (task, runtime, context) => {
        const { polls } = task.state.checkpoint;
        const now = runtime.now();

        // The read happens outside the commit; a crash before the commit just reads again.
        let status: ShellJobStatus | undefined;

        try {
          status = await reads()(task.input.sandboxId, task.input.jobId);
        } catch {
          // A failed look (an RPC hiccup) is retried at the next poll, not reported.
          status = undefined;
        }

        const following = !status || status.state === "running";

        if (following && now - task.input.createdAt < FOLLOW_LIMIT_MS) {
          await runtime.sleepUntil(
            now + shellJobPollDelay(polls),
            { phase: "poll", polls: polls + 1 },
            context,
          );

          return;
        }

        // Stopped through shell_jobs: whoever stopped it already has its result.
        if (status?.stopped || status?.state === "unknown")
          return runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "completed", result: { outcome: "stopped" } },
            }),
            context,
          );

        const notice = shellJobNotice(
          status ?? { id: task.input.jobId, command: task.input.command, state: "lost" },
          task.input.command,
        );

        const conversation = await runtime.conversation(runtime.conversationId, context);

        if (!conversation) throw new Error("Shell job conversation missing");

        await runtime.commit(async (tx) => {
          await conversation.submit(tx, {
            type: "input",
            content: shellJobMessage(task.input.jobId, {
              ...notice,
              prompt:
                "Act on this result if your work depends on it; otherwise carry on with what you were doing.",
            }),
            requestId: `shell-job:${task.id}`,
            // Joins a running turn at its next boundary, or starts one.
            whenBusy: "steer",
          });

          return {
            status: "terminal",
            outcome: { status: "completed", result: { outcome: notice.outcome } },
          };
        }, context);
      },
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

/** Start following a background job for its conversation. */
export async function followShellJob(
  harness: Harness,
  task: ReturnType<typeof shellJobWaitTask>,
  conversationId: ConversationId,
  input: Omit<JobWaitInput, "createdAt">,
  context: Context = BACKGROUND_CONTEXT,
) {
  const conversation = await harness.conversation(conversationId, context);

  if (!conversation) throw new Error("Session not found");

  await conversation.commit(async (tx) => {
    await tx.createTask(
      task,
      { ...input, createdAt: Date.now() },
      // Background: a stopped turn must not cancel the notice of a command that keeps running.
      { ownership: { kind: "conversation" }, background: true },
    );
  }, context);
}
