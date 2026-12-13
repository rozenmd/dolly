import { Children, createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { ReplyDelivery, ReplySentence } from "./issue-detail";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) =>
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
    ).toContain("No session is assigned, so nobody is notified of your reply.");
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

  it("runs the retry callback when Retry is clicked", () => {
    const onRetry = vi.fn();

    const delivery = ReplyDelivery({
      comment: { id: 4, delivery: "gave-up" },
      retrying: false,
      failed: false,
      onRetry,
    });

    const retry = Children.toArray(delivery?.props.children).find(
      (child) =>
        isValidElement<{ children: string; onClick?: () => void }>(child) &&
        child.type === "button" &&
        child.props.children === "Retry",
    );

    if (!isValidElement<{ onClick?: () => void }>(retry)) throw new Error("Retry button missing");
    expect(onRetry).not.toHaveBeenCalled();
    retry.props.onClick?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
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
