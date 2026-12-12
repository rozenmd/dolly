import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { ReplyDelivery, ReplySentence } from "./issue-detail";

/**
 * The two pieces of the issue detail that speak about delivery: the sentence under the comment box
 * and one comment's status line with its Retry. Rendered as markup, without a DOM: the copy, the
 * classes and the disabled state are what these tests pin.
 */
const render = (element: Parameters<typeof renderToStaticMarkup>[0]) =>
  // React escapes apostrophes in markup; the tests read the copy, not its entity spelling.
  renderToStaticMarkup(element).replaceAll("&#x27;", "'");

describe("ReplySentence", () => {
  it("names the project's session", () => {
    const markup = render(
      createElement(ReplySentence, { project: { code: "ACME", ownerSession: "abcdefghijkl" } }),
    );

    expect(markup).toContain("Your reply is sent to this project's session.");
    expect(markup).toContain('class="issue-reply-notice"');
    expect(markup).toContain('id="issue-reply-notice"');
  });

  it("names the chief of staff on the general project", () => {
    expect(
      render(
        createElement(ReplySentence, {
          project: { code: "GEN", ownerSession: null, isGeneral: true },
        }),
      ),
    ).toContain("Your reply is sent to the chief of staff.");
  });

  it("says nobody is notified when no session is assigned", () => {
    expect(
      render(createElement(ReplySentence, { project: { code: "ACME", ownerSession: null } })),
    ).toContain("No session is assigned to this project, so nobody is notified of your reply.");
  });

  it("renders nothing for a project the loaded list does not hold", () => {
    expect(render(createElement(ReplySentence, { project: undefined }))).toBe("");
  });
});

describe("ReplyDelivery", () => {
  const line = (comment: { id: number; delivery?: string }, extra = {}) =>
    render(
      createElement(ReplyDelivery, {
        comment,
        retrying: false,
        failed: false,
        onRetry: () => {},
        ...extra,
      }),
    );

  it.each([
    ["unassigned", "Not delivered: no session is assigned to this project."],
    ["missing", "Not delivered: the project's session no longer exists."],
    ["gave-up", "Not delivered: the session could not be reached."],
    ["paused", "Not delivered: the project is archived or the tracker is off."],
  ])("says why a %s reply did not arrive, with Retry", (delivery, text) => {
    const markup = line({ id: 4, delivery });

    expect(markup).toContain(text);
    expect(markup).toContain('class="error-text"');
    expect(markup).toContain('class="secondary-button"');
    expect(markup).toContain(">Retry</button>");
    expect(markup).not.toContain("disabled");
  });

  it("says the generic line for a value this client does not know", () => {
    const markup = line({ id: 4, delivery: "deferred-by-a-newer-server" });

    expect(markup).toContain("Not delivered.");
    expect(markup).toContain(">Retry</button>");
  });

  it("renders nothing for a comment with no delivery", () => {
    expect(line({ id: 4 })).toBe("");
  });

  it("shows Retrying… and disables the button while the request is in flight", () => {
    const markup = line({ id: 4, delivery: "gave-up" }, { retrying: true });

    expect(markup).toContain("Retrying…");
    expect(markup).toContain("disabled");
    expect(markup).not.toContain(">Retry</button>");
  });

  it("keeps the line and says so when the retry did not land", () => {
    const markup = line({ id: 4, delivery: "missing" }, { failed: true });

    expect(markup).toContain("Not delivered: the project's session no longer exists.");
    expect(markup).toContain("Could not retry. Try again.");
    expect(markup).toContain(">Retry</button>");
  });
});
