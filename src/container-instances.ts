/**
 * Container instance types. Both Dolly containers use the `durable_object` scheduling policy, so
 * the type is passed to `ctx.container.start({ instance })` instead of living in
 * cloudflare.config.ts.
 *
 * Named types (vCPU, memory, disk): lite 1/16, 256 MiB, 2 GB; basic 1/4, 1 GiB, 4 GB;
 * standard-1 1/2, 4 GiB, 8 GB; standard-2 1, 6 GiB, 12 GB; standard-3 2, 8 GiB, 16 GB;
 * standard-4 4, 12 GiB, 20 GB. https://developers.cloudflare.com/containers/platform/limits/
 */

/**
 * Claude Code runs the whole agent bridge: its own tool processes and builds alongside the
 * request. standard-3 gives it 2 vCPU, 8 GiB memory and 16 GB disk, up from standard-2's 1 vCPU,
 * 6 GiB and 12 GB.
 */
export const CLAUDE_CODE_INSTANCE_TYPE = "standard-3";
