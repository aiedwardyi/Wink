export const IMAGE_QUALITIES = ["low", "medium", "high", "xhigh", "max"] as const;
export const DEFAULT_IMAGE_QUALITY: (typeof IMAGE_QUALITIES)[number] = "high";
