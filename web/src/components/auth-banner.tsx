import type { AuthNotice } from "../lib/auth-state";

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
