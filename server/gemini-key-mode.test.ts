import { describe, expect, it } from "vitest";

import {
  GEMINI_KEY_MODEL,
  geminiFreeTierQuota,
  geminiKeyRuns,
  geminiModelsMatch,
  recordGeminiKeyModelUnavailable,
} from "./gemini-key-mode.ts";

const NOW = 1_800_000_000_000;

const NEON_LIMIT_ZERO =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-4-neon, description: Generate content input tokens per day limit exceeded on Free Tier. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon, description: Generate content requests per minute limit exceeded on Free Tier. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-neon] quotaId:GenerateContentInputTokensPerModelPerDay-FreeTier]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";

const FREE_DAILY_USED =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-4-hydrogen, description: Generate content requests per day limit exceeded on Free Tier. Please retry in 22h6m33.359904289s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-hydrogen] quotaId:GenerateRequestsPerDayPerProjectPerModel-FreeTier quotaValue:20]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:79593s]]";

const FREE_MINUTE_USED =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: gemini-4-hydrogen, description: Generate content requests per minute limit exceeded on Free Tier. Please retry in 38s., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaDimensions:map[location:global model:gemini-4-hydrogen] quotaId:GenerateRequestsPerMinutePerProjectPerModel-FreeTier quotaValue:15]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:38s]]";

describe("geminiFreeTierQuota", () => {
  it("detects free-tier limit: 0 with model and RetryInfo delay", () => {
    expect(geminiFreeTierQuota(NEON_LIMIT_ZERO, NOW)).toEqual({
      kind: "model_unavailable",
      model: "gemini-4-neon",
      resetsAt: NOW + 79_593_000,
    });
  });

  it("detects a spent free-tier daily quota (limit > 0) with RetryInfo comeback time", () => {
    expect(geminiFreeTierQuota(FREE_DAILY_USED, NOW)).toEqual({
      kind: "daily",
      model: "gemini-4-hydrogen",
      resetsAt: NOW + 79_593_000,
    });
  });

  it("falls back to prose duration and JSON RetryInfo shapes", () => {
    const prose = "Error 429: You exceeded your current quota. generate_content_free_tier_requests, limit: 50, description: requests per day limit exceeded on Free Tier. Please retry in 2h30m.";
    expect(geminiFreeTierQuota(prose, NOW)).toEqual({
      kind: "daily",
      model: null,
      resetsAt: NOW + 9_000_000,
    });
    const jsonPayload = JSON.stringify({
      error: {
        code: 429,
        message: "Quota exceeded on Free Tier",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "20", quotaDimensions: { model: "gemini-4-hydrogen" } }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: { seconds: 3600 } },
        ],
      },
    });
    expect(geminiFreeTierQuota(jsonPayload, NOW)).toEqual({
      kind: "daily",
      model: "gemini-4-hydrogen",
      resetsAt: NOW + 3_600_000,
    });
  });

  it("classifies a free-tier per-minute limit (> 0) as minute so busy handling applies", () => {
    expect(geminiFreeTierQuota(FREE_MINUTE_USED, NOW)).toEqual({
      kind: "minute",
      model: "gemini-4-hydrogen",
      resetsAt: NOW + 38_000,
    });
  });

  it("ignores non-free-tier errors", () => {
    expect(geminiFreeTierQuota("You have exhausted your quota on this model.", NOW)).toBeNull();
    expect(geminiFreeTierQuota("Error 429: Resource exhausted. Please try again later.", NOW)).toBeNull();
    expect(geminiFreeTierQuota("Error 429: Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_requests, limit: 1000", NOW)).toBeNull();
    expect(geminiFreeTierQuota("INVALID_ARGUMENT (code 400): API key not valid.", NOW)).toBeNull();
  });
});

describe("per-key model availability", () => {
  it("remembers limit: 0 models per key without affecting other keys or GEMINI_KEY_MODEL", () => {
    const freeKey = "test-free-key-isolated-1";
    const paidKey = "test-paid-key-isolated-2";
    expect(geminiKeyRuns("gemini-4-neon-high", freeKey)).toBe(true);
    expect(geminiKeyRuns("gemini-4-neon-high", paidKey)).toBe(true);

    recordGeminiKeyModelUnavailable(freeKey, "gemini-4-neon");

    expect(geminiKeyRuns("gemini-4-neon-high", freeKey)).toBe(false);
    expect(geminiKeyRuns("gemini-4-neon-medium", freeKey)).toBe(false);
    expect(geminiKeyRuns("gemini-4-neon-high")).toBe(true);
    expect(geminiKeyRuns("gemini-4-neon-high", paidKey)).toBe(true);
    expect(geminiKeyRuns(GEMINI_KEY_MODEL, freeKey)).toBe(true);

    recordGeminiKeyModelUnavailable(freeKey, GEMINI_KEY_MODEL);
    expect(geminiKeyRuns(GEMINI_KEY_MODEL, freeKey)).toBe(true);
  });

  it("matches model ids across effort suffixes", () => {
    expect(geminiModelsMatch("gemini-4-neon-high", "gemini-4-neon")).toBe(true);
    expect(geminiModelsMatch("gemini-4-neon-xhigh", "gemini-4-neon")).toBe(true);
    expect(geminiModelsMatch("gemini-4-hydrogen-medium", "gemini-4-neon")).toBe(false);
  });
});
