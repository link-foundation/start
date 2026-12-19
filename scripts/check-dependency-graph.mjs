#!/usr/bin/env bun
// Probe the same endpoint as dependency-review-action. A 403 alone can
// also mean a rate limit, a fork restriction or insufficient permissions.
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const disabled =
  /^(?:the |repository )?dependency graph (?:is |has been )?(?:disabled|not enabled)(?: (?:for|on) (?:this|the) repository)?[.!]?$/i;

function isComparison(body) {
  return (
    Array.isArray(body) &&
    body.every(
      (change) =>
        ['added', 'removed'].includes(change?.change_type) &&
        ['manifest', 'name', 'ecosystem', 'version'].every(
          (key) => typeof change[key] === 'string'
        )
    )
  );
}

export async function probeGraph(request, wait = sleep, debug = false) {
  let reason;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let delay = 2000 * attempt;
    try {
      const response = await request();
      const { status, headers } = response;
      const body = await response.json().catch(() => null);
      const message = typeof body?.message === 'string' ? body.message : '';
      const limited =
        status === 429 ||
        (status === 403 &&
          (headers.get('x-ratelimit-remaining') === '0' ||
            headers.has('retry-after') ||
            /rate.?limit|abuse/i.test(message)));
      if (debug) {
        console.log(
          'Graph probe',
          JSON.stringify({
            attempt,
            status,
            requestId: headers.get('x-github-request-id'),
            remaining: headers.get('x-ratelimit-remaining'),
            message: message.slice(0, 300),
          })
        );
      }
      if (status === 200 && isComparison(body)) {
        return 'enabled';
      }
      if (limited) {
        reason = `HTTP ${status} rate limit`;
        const reset =
          Number(headers.get('x-ratelimit-reset')) * 1000 - Date.now();
        delay = Math.max(
          delay,
          Number(headers.get('retry-after') || 60) * 1000,
          headers.get('x-ratelimit-remaining') === '0' ? reset : 0
        );
        // Do not retry early or exhaust the job waiting for a long reset.
        if (!Number.isFinite(delay) || delay > 60000) {
          break;
        }
      } else if (status === 403 && disabled.test(message.trim())) {
        return 'disabled';
      } else {
        reason =
          status === 200 ? 'invalid comparison response' : `HTTP ${status}`;
        if (status >= 400 && status < 500 && status !== 408) {
          break;
        }
      }
    } catch (error) {
      reason = 'network failure';
      if (debug) {
        console.log('Graph request failed', attempt, error.name, error.code);
      }
    }
    if (attempt < 3) {
      await wait(delay);
    }
  }
  throw new Error(
    `Dependency graph API failed (${reason}). Check token contents:read permission, repository access and rate limits. Enable Actions debug logging for probe details.`
  );
}

export async function checkGraph(
  env,
  request = () =>
    fetch(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/dependency-graph/compare/${env.COMPARE_BASE}...${env.COMPARE_HEAD}`,
      {
        headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
        signal: AbortSignal.timeout(20000),
      }
    ),
  notice = console.log
) {
  const state = await probeGraph(
    request,
    sleep,
    env.DEPENDENCY_GRAPH_DEBUG === '1'
  );
  if (state === 'disabled') {
    const help = `A repository administrator must enable Dependency graph under Settings > Advanced Security for ${env.GITHUB_REPOSITORY}, then re-run Security.`;
    if (env.GITHUB_EVENT_NAME !== 'pull_request') {
      throw new Error(help);
    }
    notice(
      `::notice::Skipping dependency review because the graph is disabled. ${help} Both lockfile audits still run.`
    );
  }
  appendFileSync(env.GITHUB_OUTPUT, `enabled=${state === 'enabled'}\n`);
}

if (import.meta.main) {
  try {
    await checkGraph(process.env);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
