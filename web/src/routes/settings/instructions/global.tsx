import { createFileRoute } from "@tanstack/react-router";
import { InstructionsScopePage } from "../../../components/instructions";
import { instructionSearch } from "../../../lib/instructions";

export const Route = createFileRoute("/settings/instructions/global")({
  validateSearch: instructionSearch,
  component: () => <InstructionsScopePage scope="global" panel={Route.useSearch().panel} />,
});
