import { pushContainerImages } from "./container-images.ts";

// The first step of `pnpm run deploy`; see container-images.ts.
await pushContainerImages();
