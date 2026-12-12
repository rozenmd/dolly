import type { AuthNotice } from "../lib/auth-state";

/**
 * The one banner dolly shows above the page: a build that was replaced under a loaded page, or a
 * sign-in revoked somewhere else.
 *
 * `role="alert"` because either one changes what the page can do: the reload prompt has to be
 * announced, and the signed-out notice explains the gate it sits on. On the phone it sits above
 * the header, with the text held to two lines so the header stays on screen.
 */
export function AuthBanner({ notice }: { notice: AuthNotice }) {
  if (notice === "build")
    return (
      <div className="auth-banner build" role="alert">
        <span className="auth-banner-text">Dolly was updated. Reload to continue.</span>
        <button type="button" className="secondary-button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );

  if (notice === "signed-out")
    return (
      <div className="auth-banner signed-out" role="alert">
        <span className="auth-banner-text">
          You were signed out on another device. Sign in again.
        </span>
      </div>
    );

  return null;
}
