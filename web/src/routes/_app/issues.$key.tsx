import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const IssuesSearch = Schema.Struct({ project: Schema.optional(Schema.String) });

export type IssuesSearch = typeof IssuesSearch.Type;

export const Route = createFileRoute("/_app/issues/$key")({
  validateSearch: (search) =>
    Option.getOrNull(Schema.decodeUnknownOption(IssuesSearch)(search)) ?? {},
});
