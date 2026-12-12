import { containerImageTag, containerImages, recordPrebuiltImages } from "./container-images.ts";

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
