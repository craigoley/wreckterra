import { expect, vi } from "vitest";
import { testTimeLimit } from "./time-limits";

const limit = testTimeLimit(expect.getState().testPath ?? "");
if (limit !== undefined) vi.setConfig({ testTimeout: limit });
