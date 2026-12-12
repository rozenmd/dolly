import { vi } from "vite-plus/test";
import { Projects } from "../src/projects";

export function transferBeforeProjectWrite(code: string, nextOwner: string) {
  const access = Projects.prototype.issuesAccess;

  return vi.spyOn(Projects.prototype, "issuesAccess").mockImplementation(async function (
    this: Projects,
    input,
  ) {
    if (input.write) {
      await this.setProjectOwner(Date.now(), {
        code,
        session: nextOwner,
        requestId: crypto.randomUUID(),
      });
    }

    return access.call(this, input);
  });
}
