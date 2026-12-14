import { createFileRoute } from "@tanstack/react-router";
import { InstructionsScopePage } from "../../../../components/instructions";
import { instructionSearch, orchestratorScope } from "../../../../lib/instructions";

export const Route = createFileRoute("/settings/instructions/orchestrator/$id")({
  validateSearch: instructionSearch,
  component: () => (
    <InstructionsScopePage
      scope={orchestratorScope(Route.useParams().id)}
      panel={Route.useSearch().panel}
      revision={Route.useSearch().revision}
    />
  ),
});
