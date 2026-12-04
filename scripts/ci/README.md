# Choosing CI jobs

[`changes.mjs`](changes.mjs) reads the full Git diff from the PR merge base or across the push range. It skips jobs for paths on the documentation allowlist and release metadata, including a change to only the package's own version. Dependency, script, workflow and unknown changes run all jobs. Missing history, empty diffs and unreadable manifests also run all jobs.

Keep `All checks passed` required in branch protection. CI and the shared selector in [`changes.yml`](../../.github/workflows/changes.yml) use the same decision. Selector failure fails the aggregate check. Release verification requests a full run. Manual CodSpeed runs always measure, and fork jobs skip the private Bartender mock.

Run the selector tests with Node 24 and Git.

```sh
node --test scripts/__tests__/ci-changes.test.mjs
```

## Mock service readiness

[`wait-for-mock.mjs`](wait-for-mock.mjs) requires a complete HTTP 200 from the loopback mock's `/api/status` without redirects. Requests have a two-second deadline and the wait has a thirty-second budget. The TLS exception applies only to this loopback probe. E2E tests still wait for each session to synchronize.

Before accepting a mock image, run the probe against that exact digest and record its OCI source and revision. Devcenter commit `cf207606c0b073dbdb2e40a293f38887b2b7152d` documents the route. Verify that the private image actually serves it.

```sh
node --test scripts/__tests__/wait-for-mock.test.mjs
```
