import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { checkoutOrderViolations, producesFiles, workflowFiles, workflowJobs } from './workflow-order.mjs';

const job = (steps) => `name: t\non: push\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;

// The images job of the v0.4.0 release.yml: the digests were downloaded, then a sparse checkout deleted them.
const v040Images = job(`      - uses: actions/download-artifact@v8
        with:
          pattern: digest-server-*
          path: digests
          merge-multiple: true
      - uses: actions/checkout@v7
        with:
          sparse-checkout: scripts/release-aliases.mjs
      - name: Publish
        run: cat digests/amd64.txt
`);

test('every repository workflow runs each checkout before any step that downloads or writes files', () => {
  const files = workflowFiles();
  assert.ok(files.some((file) => basename(file) === 'release.yml'));
  for (const file of files) assert.deepEqual(checkoutOrderViolations(readFileSync(file, 'utf8'), file), []);
});

test('the parser finds every job of release.yml with its steps', () => {
  const jobs = workflowJobs(
    readFileSync(
      workflowFiles().find((file) => basename(file) === 'release.yml'),
      'utf8',
    ),
  );
  assert.deepEqual(
    jobs.map((j) => j.id),
    ['preflight', 'npm', 'build', 'images', 'release', 'aliases', 'nuget', 'npm-publish'],
  );
  for (const j of jobs) assert.ok(j.reusable || j.steps.length > 0, `${j.id} has steps`);
  const images = jobs.find((j) => j.id === 'images');
  assert.match(images.steps[0], /actions\/checkout@/);
});

test('refuses a checkout after a download, as in the v0.4.0 images job', () => {
  const [violation] = checkoutOrderViolations(v040Images, 'release.yml');
  assert.match(violation, /job publish: step 2 \(actions\/checkout\) runs after step 1, which downloads artifacts/);
});

test('accepts the same steps with the checkout first', () => {
  const fixed = job(`      - uses: actions/checkout@v7
      - uses: actions/download-artifact@v8
        with:
          path: digests
      - run: cat digests/amd64.txt
`);
  assert.deepEqual(checkoutOrderViolations(fixed), []);
});

test('refuses a checkout after a run step that writes into the workspace', () => {
  const steps = job(`      - run: echo ok > state.txt
      - uses: actions/checkout@v7
`);
  assert.equal(checkoutOrderViolations(steps).length, 1);
  assert.equal(producesFiles('      - run: mkdir -p out'), 'creates files');
  assert.equal(producesFiles('      - run: gh release download v1.2.3 --dir released'), 'creates files');
});

test('allows step outputs, the summary, /dev/null and the runner temp folder before a checkout', () => {
  const steps = job(`      - name: Gate
        run: |
          echo "publish=false" >> "$GITHUB_OUTPUT"
          echo note >> $GITHUB_STEP_SUMMARY
          command -v jq > /dev/null 2>&1
          echo x > "$RUNNER_TEMP/scratch"
      - uses: actions/checkout@v7
`);
  assert.deepEqual(checkoutOrderViolations(steps), []);
});

test('skips reusable-workflow jobs and refuses a job whose steps it cannot read', () => {
  const reusable = 'jobs:\n  npm:\n    uses: ./.github/workflows/npm-tarballs.yml\n';
  assert.deepEqual(checkoutOrderViolations(reusable), []);
  const unreadable = 'jobs:\n  odd:\n    runs-on: ubuntu-latest\n    steps: [{uses: actions/checkout@v7}]\n';
  assert.match(checkoutOrderViolations(unreadable)[0], /no steps found/);
});

test('reads past column-0 comments between jobs and quoted job ids and uses values', () => {
  const text = `on: push
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
# A comment between jobs.

  'second':
    runs-on: ubuntu-latest
    steps:
      - uses: "actions/download-artifact@v8"
        with:
          path: digests
      # A comment inside the steps.
      - uses: 'actions/checkout@v7'
`;
  assert.deepEqual(
    workflowJobs(text).map((j) => j.id),
    ['first', 'second'],
  );
  assert.equal(checkoutOrderViolations(text).length, 1);
});

test('refuses a workflow in which it finds no jobs', () => {
  assert.match(checkoutOrderViolations('on: push\njobs: {}\n')[0], /no jobs found/);
});

test('npm publishing follows the Release and has only OIDC and read permissions', () => {
  const workflow = readFileSync(
    workflowFiles().find((file) => basename(file) === 'release.yml'),
    'utf8',
  ).replaceAll('\r', '');
  const publish = workflow.match(/^ {2}npm-publish:\n(?:^ {4}.*\n)+/m)?.[0];
  assert.ok(publish);
  assert.match(publish, /^ {4}needs: \[preflight, release, aliases\]$/m);
  assert.match(publish, /^ {4}if: vars\.NPM_PUBLISH_ENABLED == 'true'$/m);
  assert.match(publish, /^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n {4}steps:$/m);
  assert.match(publish, /^ {10}persist-credentials: false$/m);
  assert.doesNotMatch(publish, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.|github\.token|\bpack\b/);
  assert.match(publish, /run: node scripts\/npm-publish\.mjs /);
});

// #418: the release steps' own shell, run as GitHub Actions runs it (bash -eo pipefail), against a stub `node` or `docker`
// in a temporary folder. Nothing reaches a registry or the GitHub API.
const releaseJobs = () =>
  workflowJobs(
    readFileSync(
      workflowFiles().find((file) => basename(file) === 'release.yml'),
      'utf-8',
    ),
  );

/** The `run: |` script of the named step in the named release.yml job, de-indented, with the matrix role filled in. */
const releaseStepScript = (jobId, stepName, role = 'server') => {
  const step = releaseJobs()
    .find((j) => j.id === jobId)
    ?.steps.find((s) => s.split('\n').some((line) => [`name: ${stepName}`, `- name: ${stepName}`].includes(line.trim())));
  assert.ok(step, `release.yml job ${jobId} has a step named ${stepName}`);
  const lines = step.split('\n');
  const start = lines.findIndex((line) => /^\s*run: \|\s*$/u.test(line));
  assert.notEqual(start, -1, `${stepName} has a block run script`);
  const body = lines.slice(start + 1);
  const indent = /^ */u.exec(body[0])[0].length;
  const script = body
    .map((line) => line.slice(indent))
    .join('\n')
    .replaceAll(`\${{ matrix.role }}`, role);
  assert.doesNotMatch(script, /\$\{\{/u, 'every expression in the script is filled in');
  return `${script}\n`;
};

const hasTool = (tool) => spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).status === 0;
// CI must run these; a contributor machine without bash or jq skips them.
const shellSkip = process.env.CI || (hasTool('bash') && hasTool('jq')) ? false : 'needs bash and jq';

/** Runs a step script in a fresh folder with the given stubs first on PATH and a stub registry seeded from `state`. */
const runStep = (script, { stubs = {}, env = {}, files = {}, state = {} } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'logbird-release-step-'));
  const bin = join(dir, 'bin');
  const work = join(dir, 'work');
  for (const folder of [bin, work, join(dir, 'state')]) {
    mkdirSync(folder);
  }
  for (const [name, text] of Object.entries(state)) {
    writeFileSync(join(dir, 'state', name), text);
  }
  for (const [name, text] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${text}`, { mode: 0o755 });
  }
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(work, name), text);
  }
  // Relative paths also work when Windows invokes a Linux bash through WSL.
  writeFileSync(join(dir, 'step.sh'), 'export PATH="$PWD/../bin:$PATH" GITHUB_OUTPUT="$PWD/../output" STUB_STATE="$PWD/../state"\n' + script);
  writeFileSync(join(dir, 'output'), '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '../step.sh'], {
    cwd: work,
    encoding: 'utf-8',
    env: {
      ...process.env,
      WSLENV: [process.env.WSLENV, ...Object.keys(env)].filter(Boolean).join(':'),
      ...env,
    },
  });
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf-8') : '');
  return { ...result, read, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
};

/** Runs the step, hands the result to `check`, and always removes its folder. */
const withStep = (script, options, check) => {
  const run = runStep(script, options);
  try {
    check(run);
  } finally {
    run.cleanup();
  }
};

const nodeStub = `if [[ -n "$STUB_NODE_FAIL" ]]; then echo "Tag v9.9.9 must match v1.4.2." >&2; exit 1; fi
printf '%s\\n' "$STUB_NODE_OUT"
`;

test('preflight: a failing or malformed version check fails the step and writes no version', { skip: shellSkip }, () => {
  const script = releaseStepScript('preflight', 'Resolve version');
  withStep(script, { stubs: { node: nodeStub }, env: { GITHUB_REF_NAME: 'v9.9.9', STUB_NODE_FAIL: '1' } }, (run) => {
    assert.notEqual(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.read('output'), '');
  });
  for (const printed of ['', 'v1.4.2', '1.4', '1.4.2-rc.1']) {
    withStep(script, { stubs: { node: nodeStub }, env: { GITHUB_REF_NAME: 'v1.4.2', STUB_NODE_OUT: printed } }, (run) => {
      assert.notEqual(run.status, 0, `accepted ${JSON.stringify(printed)}`);
      assert.equal(run.read('output'), '');
    });
  }
  withStep(script, { stubs: { node: nodeStub }, env: { GITHUB_REF_NAME: 'v1.4.2', STUB_NODE_OUT: '1.4.2' } }, (run) => {
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.read('output'), 'version=1.4.2\n');
  });
});

// A registry in $STUB_STATE: one file per tag holding its digest. `create` writes each --tag unless STUB_CREATE says
// otherwise (`ignore`: exits 0 and moves nothing; `first`: moves only the first tag); every call is logged.
const dockerStub = `key() { printf '%s' "$1" | tr '/:@' '___'; }
echo "$*" >> "$STUB_STATE/calls"
if [[ "$1 $2 $3" == "buildx imagetools create" ]]; then
  shift 3
  tags=()
  while [[ "$1" == --tag ]]; do tags+=("$2"); shift 2; done
  [[ "$STUB_CREATE" == ignore ]] && exit 0
  [[ "$STUB_CREATE" == first ]] && tags=("\${tags[0]}")
  for tag in "\${tags[@]}"; do printf '%s' "\${1##*@}" > "$STUB_STATE/$(key "$tag")"; done
elif [[ "$1 $2 $3" == "buildx imagetools inspect" ]]; then
  file="$STUB_STATE/$(key "$4")"
  [[ -f "$file" ]] || { echo "ERROR: $4: not found" >&2; exit 1; }
  printf '{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"%s"}\\n' "$(cat "$file")"
else
  echo "unexpected docker $*" >&2
  exit 2
fi
`;

const IMAGE = 'ghcr.io/joodlab/logbird-server';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OLD = `sha256:${'b'.repeat(64)}`;
const NEWER = `sha256:${'c'.repeat(64)}`;
const stateKey = (tag) => tag.replaceAll(/[/:@]/gu, '_');
const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

/** Runs the alias step for logbird-server 1.4.2 against a registry seeded with `registry` (tag → digest). */
const moveAliases = ({ minor = 'true', latest = 'true', create = '', registry = {} }, check) =>
  withStep(
    releaseStepScript('aliases', 'Move the aliases to the published index'),
    {
      stubs: { docker: dockerStub },
      files: { 'image-server.txt': `${IMAGE}:1.4.2@${DIGEST}\n` },
      state: Object.fromEntries(Object.entries({ [`${IMAGE}:1.4.2`]: DIGEST, ...registry }).map(([tag, digest]) => [stateKey(tag), digest])),
      env: {
        IMAGE,
        VERSION: '1.4.2',
        MINOR: minor,
        LATEST: latest,
        STUB_CREATE: create,
        // docker/metadata-action's list: the semver and raw rules both produce latest.
        TAGS: `${IMAGE}:1.4.2\n${IMAGE}:1.4\n${IMAGE}:latest\n${IMAGE}:latest`,
      },
    },
    (run) => check({ ...run, tag: (tag) => run.read(`state/${stateKey(tag)}`), calls: run.read('state/calls') }),
  );

test('aliases: moves X.Y and latest once each, then confirms both resolve to the receipt', { skip: shellSkip }, () => {
  moveAliases({ registry: { [`${IMAGE}:1.4`]: OLD, [`${IMAGE}:latest`]: OLD } }, (run) => {
    assert.equal(run.status, 0, run.stderr);
    const calls = run.calls.trim().split('\n');
    assert.deepEqual(
      calls.filter((call) => call.includes(' create ')),
      [`buildx imagetools create --tag ${IMAGE}:1.4 --tag ${IMAGE}:latest ${IMAGE}@${DIGEST}`],
    );
    // The exact tag before the move, then each moved alias after it.
    assert.deepEqual(
      calls.filter((call) => call.includes(' inspect ')).map((call) => call.split(' ')[3]),
      [`${IMAGE}:1.4.2`, `${IMAGE}:1.4`, `${IMAGE}:latest`],
    );
    assert.equal(run.tag(`${IMAGE}:1.4`), DIGEST);
    assert.equal(run.tag(`${IMAGE}:latest`), DIGEST);
    assert.match(run.stdout, new RegExp(escape(`${IMAGE}:latest -> ${DIGEST}`), 'u'));
  });
});

test('aliases: fails when the create succeeds but an alias does not resolve to the receipt', { skip: shellSkip }, () => {
  const stale = { [`${IMAGE}:1.4`]: OLD, [`${IMAGE}:latest`]: OLD };
  moveAliases({ create: 'ignore', registry: stale }, (run) => {
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stdout, new RegExp(escape(`${IMAGE}:1.4 resolves to '${OLD}', not ${DIGEST}`), 'u'));
  });
  // Only the first tag moved: X.Y checks out, latest does not.
  moveAliases({ create: 'first', registry: stale }, (run) => {
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stdout, new RegExp(escape(`${IMAGE}:1.4 -> ${DIGEST}`), 'u'));
    assert.match(run.stdout, new RegExp(escape(`${IMAGE}:latest resolves to '${OLD}'`), 'u'));
  });
  // A first release: the aliases never existed and the create left them missing.
  moveAliases({ create: 'ignore' }, (run) => {
    assert.notEqual(run.status, 0, run.stdout);
    assert.match(run.stderr, /not found/u);
  });
});

test('aliases: leaves, and does not check, an alias a newer release holds', { skip: shellSkip }, () => {
  moveAliases({ latest: 'false', registry: { [`${IMAGE}:1.4`]: OLD, [`${IMAGE}:latest`]: NEWER } }, (run) => {
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.tag(`${IMAGE}:1.4`), DIGEST);
    assert.equal(run.tag(`${IMAGE}:latest`), NEWER);
    assert.doesNotMatch(run.calls, /inspect \S+:latest/u);
  });
  moveAliases({ minor: 'false', latest: 'false', registry: { [`${IMAGE}:1.4`]: NEWER } }, (run) => {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /No alias moves/u);
    assert.doesNotMatch(run.calls, / create /u);
    assert.equal(run.tag(`${IMAGE}:1.4`), NEWER);
  });
});

test('aliases: moves nothing when the exact tag no longer points at the receipt', { skip: shellSkip }, () => {
  moveAliases({ registry: { [`${IMAGE}:1.4.2`]: OLD } }, (run) => {
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, new RegExp(escape(`${IMAGE}:1.4.2 now points at ${OLD}`), 'u'));
    assert.doesNotMatch(run.calls, / create /u);
  });
});

test('release jobs hand off the same architecture digests and image receipts', () => {
  const jobs = new Map(releaseJobs().map(({ id, steps }) => [id, steps]));
  const artifact = (job, action, ...fields) => {
    const matches = jobs.get(job).filter((step) => {
      const lines = step.split('\n').map((line) => line.trim());
      return step.includes(`actions/${action}-artifact@`) && fields.every((field) => lines.includes(field));
    });
    assert.equal(matches.length, 1, `${job}: expected one ${action} for ${fields.join(', ')}`);
  };
  artifact('build', 'upload', 'name: digest-${{ matrix.role }}-${{ matrix.arch }}', 'path: ${{ matrix.arch }}.txt');
  artifact('images', 'download', 'pattern: digest-${{ matrix.role }}-*', 'path: digests', 'merge-multiple: true');
  const receipt = 'name: image-${{ matrix.role }}';
  artifact('images', 'upload', receipt, 'path: image-${{ matrix.role }}.txt');
  artifact('images', 'download', receipt, 'path: previous');
  artifact('release', 'download', 'pattern: image-*', 'path: receipts', 'merge-multiple: true');
  assert.match(releaseStepScript('release', 'Assemble image receipt'), /receipts\/image-\$role\.txt/u);
  artifact('aliases', 'download', receipt);
  assert.match(releaseStepScript('aliases', 'Move the aliases to the published index'), /cat "image-server\.txt"/u);
});
