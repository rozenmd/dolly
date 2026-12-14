import { activeTask, deliverTaskInput, INITIAL_TASK, taskAssignment } from "./task-state";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineTask, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { shellJobMessage, type CiWaitOutcome } from "./ci-wait-message";
import { shellJobPollDelay, type ShellJobStatus } from "./shell-job";

type JobWaitInput = {
  readonly sandboxId: string;
  readonly task?: string;
  readonly jobId: string;
  readonly command: string;
  readonly createdAt: number;
};

type JobWaitState = { readonly phase: "poll"; readonly polls: number };

type JobWaitResult = { readonly outcome: CiWaitOutcome | "stopped" };

export type ShellJobReads = (sandboxId: string, jobId: string) => Promise<ShellJobStatus>;

const FOLLOW_LIMIT_MS = 3 * 60 * 60 * 1000;

const HEADLINE_COMMAND = 80;

const fence = (text: string) => `\`\`\`\n${text.replaceAll("```", "``​`")}\n\`\`\``;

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

        let status: ShellJobStatus | undefined;

        try {
          status = await reads()(task.input.sandboxId, task.input.jobId);
        } catch {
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
          await deliverTaskInput(tx, conversation, {
            kind: "shell",
            sourceId: task.input.jobId,
            outcome: notice.outcome,
            task: task.input.task ?? INITIAL_TASK,
            at: now,
            content: shellJobMessage(task.input.jobId, {
              ...notice,
              prompt:
                "Act on this result if your work depends on it; otherwise carry on with what you were doing.",
            }),
            requestId: `shell-job:${task.id}`,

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
    const at = Date.now();
    const assignment = await activeTask(tx, conversationId);

    const id = await tx.createTask(
      task,
      { ...input, createdAt: at, task: assignment },

      { ownership: { kind: "conversation" }, background: true },
    );

    await taskAssignment(tx, conversationId, "shell", String(id), at, assignment);
  }, context);
}
