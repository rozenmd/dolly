import { containerImages, ensurePushed } from "./container-images.ts";

// The first step of `pnpm run deploy`; see container-images.ts.
for (const image of Object.values(containerImages)) ensurePushed(image);
