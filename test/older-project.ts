import { vi } from "vite-plus/test";
import { Projects } from "../src/projects";

export function olderProjectCreates() {
  const issueCreate = Projects.prototype.createIssue;
  const epicCreate = Projects.prototype.createEpic;

  const issue = vi.spyOn(Projects.prototype, "createIssue").mockImplementation(async function (
    this: Projects,
    now,
    { comment: _input, status, ...input },
  ) {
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
