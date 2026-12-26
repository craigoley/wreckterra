import { configure } from "@testing-library/react";
import { expect, vi } from "vitest";
import { SCREEN_WAIT_MS, testTimeLimit } from "./time-limits";

const limit = testTimeLimit(expect.getState().testPath ?? "");
if (limit !== undefined) vi.setConfig({ testTimeout: limit });

configure({ asyncUtilTimeout: SCREEN_WAIT_MS });
