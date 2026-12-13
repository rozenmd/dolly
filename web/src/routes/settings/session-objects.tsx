import { createFileRoute } from "@tanstack/react-router";
import { SessionObjectsSettings } from "../../components/session-objects";

export const Route = createFileRoute("/settings/session-objects")({
  component: SessionObjectsSettings,
});
