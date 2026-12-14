import { createFileRoute } from "@tanstack/react-router";
import { InstructionsLayout } from "../../components/instructions";

export const Route = createFileRoute("/settings/instructions")({ component: InstructionsLayout });
