import { createFileRoute } from "@tanstack/react-router";
import { InstructionsScopePage } from "../../../components/instructions";
import { instructionSearch } from "../../../lib/instructions";

export const Route = createFileRoute("/settings/instructions/chief")({
  validateSearch: instructionSearch,
  component: () => (
    <InstructionsScopePage
      scope="chief"
      panel={Route.useSearch().panel}
      revision={Route.useSearch().revision}
    />
  ),
});
