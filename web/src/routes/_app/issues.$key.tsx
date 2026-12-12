import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** An issue's address keeps the list's project selection: `?project=CODE`, or all projects. */
const IssuesSearch = Schema.Struct({ project: Schema.optional(Schema.String) });

export type IssuesSearch = typeof IssuesSearch.Type;

// A pathless-layout child like /issues: the app renders the list and this page's panel, this route
// owns the `/issues/CODE-123` address.
export const Route = createFileRoute("/_app/issues/$key")({
  validateSearch: (search) =>
    Option.getOrNull(Schema.decodeUnknownOption(IssuesSearch)(search)) ?? {},
});
