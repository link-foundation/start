// Direct bun test uses the same safeguards as the package test runner.
import { offlineAiEnv } from '../../../scripts/run-js-tests.mjs';

Object.assign(process.env, offlineAiEnv);
