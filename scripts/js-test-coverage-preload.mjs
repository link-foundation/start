import { afterAll } from 'bun:test';
import { flushCoverage } from './js-coverage-preload.mjs';

// Native bun:test can finish without emitting the Node process exit event.
// The global hook runs after the complete suite and is loaded only by bun test.
afterAll(flushCoverage);
