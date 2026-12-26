// Live model probes are exceptional. Listing available scenarios is offline.
// A parent environment variable or a CI invocation can never approve a run.
export function approveOne(cases, index = process.argv[2]) {
  const selected = Number(index);
  if (!Number.isInteger(selected) || selected < 1 || selected > cases.length) {
    cases.forEach((scenario, i) => {
      console.error(i + 1, JSON.stringify(scenario.slice(0, 3)));
    });
    throw new Error('Select one numbered case after explicit user approval.');
  }
  const scenario = cases[selected - 1];
  const message =
    'Type run to approve one live model request for ' +
    JSON.stringify(scenario.slice(0, 3));
  if (
    process.env.CI ||
    !process.stdin.isTTY ||
    globalThis.prompt(message) !== 'run'
  ) {
    throw new Error('Live run requires individual approval in a terminal.');
  }
  console.error(
    'Convert the result into an offline regression before another run.'
  );
  return scenario;
}
