import { createFileRoute } from "@tanstack/react-router";
import { InstructionsIndex } from "../../../components/instructions";

export const Route = createFileRoute("/settings/instructions/")({ component: InstructionsIndex });
