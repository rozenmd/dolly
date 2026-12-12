import { createFileRoute } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The Issues page's selection: `?project=CODE`, or all projects when it names none. */
const IssuesSearch = Schema.Struct({ project: Schema.optional(Schema.String) });

export type IssuesSearch = typeof IssuesSearch.Type;

// A pathless-layout child like /feed: the app renders the page, this route owns its URL.
export const Route = createFileRoute("/_app/issues/")({
  validateSearch: (search) =>
    Option.getOrNull(Schema.decodeUnknownOption(IssuesSearch)(search)) ?? {},
});
