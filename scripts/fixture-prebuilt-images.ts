import { containerImageTag, containerImages, recordPrebuiltImages } from "./container-images.ts";

// For `pnpm build:prebuilt-images` (CI's dry run): records placeholder digests for the current image
// tags, so the referenced-images build can be checked without registry access. A real deploy runs
// push-container-images.ts first, which overwrites them.
const account = "0".repeat(32);
const digest = `sha256:${"0".repeat(64)}`;

recordPrebuiltImages(
  new Map(
    Object.values(containerImages).map((image) => [
      image,
      {
        tag: containerImageTag(image),
        reference: `registry.cloudflare.com/${account}/${image.repository}@${digest}`,
      },
    ]),
  ),
);
