import { vi } from "vite-plus/test";
import { Projects } from "../src/projects";

/** Emulate pre-comment objects, including their lack of a needs-you precheck. */
export function olderProjectCreates() {
  const issueCreate = Projects.prototype.createIssue;
  const epicCreate = Projects.prototype.createEpic;

  const issue = vi.spyOn(Projects.prototype, "createIssue").mockImplementation(async function (
    this: Projects,
    now,
    { comment: _input, status, ...input },
  ) {
    // The current implementation rejects needs-you without a comment. Allow it through in the fake
    // so a caller that forgets its own precheck would see a successful write, just as on old code.
    const { comment: _answer, ...answer } = await issueCreate.call(this, now, {
      ...input,
      status: status === "needs you" ? "in review" : status,
    });

    return answer;
  });

  const epic = vi.spyOn(Projects.prototype, "createEpic").mockImplementation(async function (
    this: Projects,
    now,
    { comment: _input, ...input },
  ) {
    const { comment: _answer, ...answer } = await epicCreate.call(this, now, input);

    return answer;
  });

  return { issue, epic };
}
