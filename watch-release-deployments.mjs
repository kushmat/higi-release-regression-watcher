import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const releaseBranch = 'refs/heads/release';
const organization = 'https://dev.azure.com/higicore';

function regressionParameters(tags, fullRegression) {
  return {
    higiEnvironment: 'Stg',
    parallelRuns: fullRegression ? '5' : '1',
    testTags: fullRegression ? '(@Api)' : tags.join(' or '),
    excludeTags: '(@wip or @LongRunning)',
  };
}

async function request(project, endpoint, query, body) {
  const url = new URL(`${organization}/${encodeURIComponent(project)}/_apis/${endpoint}`);
  url.search = new URLSearchParams({ 'api-version': '7.1', ...query });
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      Authorization: 'Basic ' + Buffer.from(':' + process.env.AZDO_PAT).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${project} ${endpoint} returned HTTP ${response.status}`);
  return { data: await response.json(), continuation: response.headers.get('x-ms-continuationtoken') };
}

async function listBuilds(query) {
  const builds = [];
  let continuation;
  do {
    const page = await request('Higi Core Services', 'build/builds', {
      branchName: releaseBranch,
      ...query,
      $top: '100',
      ...(continuation && { continuationToken: continuation }),
    });
    builds.push(...page.data.value);
    continuation = page.continuation;
  } while (continuation);
  return builds;
}

async function deployedTags(build, mappings) {
  const tags = new Set();
  const staged = mappings.filter(({ stage }) => stage !== undefined);
  if (build.result === 'succeeded') {
    for (const { tag, stage } of mappings) {
      if (stage === undefined) tags.add(tag);
    }
  }
  if (staged.length) {
    const { data } = await request('Higi Core Services', `build/builds/${build.id}/timeline`);
    for (const { stage, tag } of staged) {
      const records = data.records.filter((record) =>
        record.type === 'Stage' && (record.identifier === stage || record.name === stage));
      // Ambiguous stage names require a unique identifier in the configuration.
      if (records.length === 1 && records[0].state === 'completed' && records[0].result === 'succeeded') {
        tags.add(tag);
      }
    }
  }
  return [...tags].sort();
}

async function queueRegression(buildIds, parameters, stateDir, qaRef) {
  const key = createHash('sha256').update(JSON.stringify(buildIds)).digest('hex');
  const claim = join(stateDir, `batch-${key}.json`);
  const buildId = buildIds.join(', ');
  try {
    await writeFile(claim, JSON.stringify({ status: 'queue-requested', buildIds, parameters }), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') return;
    throw error;
  }

  let runId;
  try {
    const { data } = await request('QA', 'pipelines/265/runs', {}, {
      resources: { repositories: { self: { refName: qaRef } } },
      templateParameters: parameters,
    });
    if (!Number.isSafeInteger(data.id)) throw new Error('Azure DevOps did not return a run ID');
    runId = data.id;
  } catch (error) {
    throw new Error(`Build ${buildId}: ${error.message}. Check QA pipeline 265 before clearing ${claim}.`);
  }
  console.log(`Build ${buildId} queued QA run https://dev.azure.com/higicore/QA/_build/results?buildId=${runId}`);
  const receipt = claim + '.tmp';
  await writeFile(receipt, JSON.stringify({ status: 'queued', buildIds, runId, parameters }));
  await rename(receipt, claim);
}

async function checkRelease(services, since, queue, stateDir, qaRef) {
  const handled = new Set();
  if (queue) {
    for (const file of await readdir(stateDir)) {
      if (/^build-\d+\.json$/.test(file)) handled.add(Number(file.slice(6, -5)));
      if (!/^batch-[a-f0-9]+\.json$/.test(file)) continue;
      const { buildIds } = JSON.parse(await readFile(join(stateDir, file), 'utf8'));
      for (const id of buildIds) handled.add(id);
    }
  }

  const builds = await listBuilds({
    statusFilter: 'completed',
    queryOrder: 'finishTimeAscending',
    minTime: since,
  });
  const pending = builds.filter((build) =>
    build.sourceBranch === releaseBranch && build.status === 'completed' && !handled.has(build.id));
  if (!pending.length) return;

  const tags = new Set();
  let fullRegression = true;
  for (const build of pending) {
    const mappings = services.filter(({ definitionId }) => definitionId === build.definition?.id);
    const deployed = await deployedTags(build, mappings);
    for (const tag of deployed) tags.add(tag);
    if (build.result !== 'succeeded' || mappings.some(({ tag }) => !deployed.includes(tag))) {
      fullRegression = false;
    }
  }

  // Query the whole project so an unmapped release run can also hold the batch.
  const active = await listBuilds({ statusFilter: 'notStarted,inProgress,postponed,cancelling' });
  if (active.some((build) => build.sourceBranch === releaseBranch && build.status !== 'completed')) {
    console.log('Waiting for active release pipelines to complete');
    return;
  }

  // A run may have completed between the completed and active queries.
  const latest = await listBuilds({
    statusFilter: 'completed',
    queryOrder: 'finishTimeAscending',
    minTime: since,
  });
  const observed = new Set(builds.map(({ id }) => id));
  if (latest.some(({ id }) => !observed.has(id))) return;

  const buildIds = [...new Set(pending.map(({ id }) => id))].sort((a, b) => a - b);
  if (!fullRegression && !tags.size) {
    console.log(`Builds ${buildIds.join(', ')} have no verified successful deployments`);
    if (queue) {
      for (const id of buildIds) {
        await writeFile(join(stateDir, `build-${id}.json`), JSON.stringify({ status: 'skipped' }));
      }
    }
    return;
  }
  const parameters = regressionParameters([...tags].sort(), fullRegression);
  if (queue) {
    await queueRegression(buildIds, parameters, stateDir, qaRef);
  } else {
    console.log(`Builds ${buildIds.join(', ')} would queue QA pipeline 265 with ${JSON.stringify(parameters)}`);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' },
    since: { type: 'string' },
    queue: { type: 'boolean' },
    watch: { type: 'boolean' },
    'state-dir': { type: 'string', default: '.artifacts/release-deployment-watcher' },
  } });
  const since = values.since ? new Date(values.since) : new Date();
  if (!values.config || Number.isNaN(since.valueOf()) || !process.env.AZDO_PAT) {
    throw new Error('Supply --config FILE and AZDO_PAT. Optional --since takes an ISO timestamp.');
  }
  const { services, qaRef = 'refs/heads/develop' } = JSON.parse(await readFile(values.config, 'utf8'));
  if (typeof qaRef !== 'string' || !qaRef.startsWith('refs/heads/') || !Array.isArray(services) ||
      !services.length || services.some((service) => !service ||
        !Number.isSafeInteger(service.definitionId) || service.definitionId < 1 ||
        typeof service.tag !== 'string' || !/^@[\w-]+$/.test(service.tag) ||
        (service.stage !== undefined && (typeof service.stage !== 'string' || !service.stage.trim())))) {
    throw new Error('Configure a QA branch ref and services with a positive definitionId, Cucumber tag, and optional deployment stage.');
  }
  const stateDir = values['state-dir'];
  if (values.queue) await mkdir(stateDir, { recursive: true });

  console.log(`Checking release runs since ${since.toISOString()}`);
  do {
    try {
      await checkRelease(services, since.toISOString(), values.queue, stateDir, qaRef);
    } catch (error) {
      if (!values.watch) throw error;
      console.error(error.message);
    }
    if (values.watch) await delay(60_000);
  } while (values.watch);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
