# Higi Release Regression Watcher

Requires Node.js 22 or later. The watcher uses Node.js built-ins and has no dependencies to install.

The [release deployment watcher](watch-release-deployments.mjs) checks
Azure DevOps runs in **Higi Core Services** on `refs/heads/release`.
It waits for all active release runs in the project to finish. When the
completed batch succeeds, it queues one **QA pipeline 265** run with the
regular `(@Api)` include tag, five Cucumber workers per eligible batch,
and the `Stg` environment. If a run fails or a mapped deployment stage does
not succeed, the watcher queues only tags for verified successful services.
These custom-tag runs use one worker because service tags can include
`@SingleThread` tests. Both modes exclude `@wip` and `@LongRunning`.

Copy `services.example.json` to `services.json`. Replace the example definition
ID and stage with the source pipeline's `definitionId` and deployment stage
identifier or exact display name. Confirm that the QA branch contains the
nightly YAML.

For a dedicated pipeline whose successful completion guarantees deployment,
omit `stage`. For shared pipelines, map each service to its own deployment
stage. A completed, successful mapped stage qualifies even if another stage
failed. Missing, skipped, ambiguous, or unsuccessful stages contribute no tags.

Set `AZDO_PAT` in the process environment through your secret manager. The
identity needs permission to read source builds and timelines and, for queue
mode, permission to queue QA pipeline 265. Preview with:

```bash
node watch-release-deployments.mjs --config services.json --since 2026-12-04T00:00:00Z
```

Add `--queue --watch` to queue eligible runs and poll every minute. Without
`--since`, monitoring starts at process launch. On restart, reuse the previous
start timestamp or supply an earlier recovery timestamp to cover downtime.
Keep one watcher running per project and reuse the same durable `--state-dir`
across restarts. It defaults to `.artifacts/release-deployment-watcher` and
stores queue claims for batches of source runs. If a queue request errors or the process exits during submission, check
QA pipeline 265 for the resulting run before removing that batch's claim to retry.
