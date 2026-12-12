                                                                                           
export const screenshotsBucket = {
  name: "dolly-screenshots",
  locationHint: "weur",
  publicAccess: false,
} as const;

export const screenshotsExpiry = {
  id: "expire-assets-after-30-days",
  enabled: true,
  prefix: "",
  deleteObjectsTransition: {
    condition: { type: "Age", maxAge: 30 * 24 * 60 * 60 },
  },
} as const;
