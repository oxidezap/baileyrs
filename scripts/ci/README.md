# Choosing CI jobs

[`changes.mjs`](changes.mjs) reads the full Git diff from the PR merge base or across the push range, including deleted paths and both sides of renames. It decides from the diff rather than the PR title, author or branch name. It skips jobs for paths on the documentation allowlist and release metadata, including a change to only the package's own version. Dependency, script, export, other package field, workflow and unknown changes run all jobs. Missing history, empty diffs and unreadable manifests also run all jobs.

Keep `All checks passed` required in branch protection. CI and the shared selector in [`changes.yml`](../../.github/workflows/changes.yml) use the same decision. Selector failure fails the aggregate check. Release verification requests a full run. Manual CodSpeed runs always measure, and fork jobs skip the private Bartender mock.

Run the selector tests with Node 24 and Git.

```sh
node --test scripts/__tests__/ci-changes.test.mjs
```

## Mock service readiness

[`wait-for-mock.mjs`](wait-for-mock.mjs) requires a complete HTTP 200 from the loopback mock's `/api/status` without redirects. Requests have a two-second deadline and the wait has a thirty-second budget. The TLS exception applies only to this loopback probe. E2E tests still wait for each session to synchronize. HTTP readiness alone cannot validate a returning login or explain ACK 503.

Before accepting an image, set `BARTENDER_IMAGE` to the exact `image@sha256:digest` and record its OCI source, revision and build provenance. Verify that the private image actually serves the route described by devcenter commit `cf207606c0b073dbdb2e40a293f38887b2b7152d`.

```sh
(
  docker run --rm -d --name baileyrs-readiness -p 127.0.0.1:8080:8080 \
    -e CHATSTATE_TTL_SECS=3 -e ADV_SECRET_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    "${BARTENDER_IMAGE:?Set the image and digest}" || exit "$?"
  probe_status=0
  node scripts/ci/wait-for-mock.mjs || probe_status=$?
  stop_status=0
  docker stop baileyrs-readiness || stop_status=$?
  exit "$((probe_status != 0 ? probe_status : stop_status))"
)
```

```sh
node --test scripts/__tests__/wait-for-mock.test.mjs
```
