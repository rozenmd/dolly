declare const __DOLLY_BUILD__: string;

const BUILD_ID = /^[0-9a-z]{4,40}$/;

const UNKNOWN = "unknown";

const named: string | undefined =
  typeof __DOLLY_BUILD__ === "undefined" ? undefined : __DOLLY_BUILD__;

export const BUILD: string | undefined =
  named !== undefined && named !== UNKNOWN && BUILD_ID.test(named) ? named : undefined;
