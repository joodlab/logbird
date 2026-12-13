import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { artifactHandoffs, artifactReadViolations, checkoutOrderViolations, producesFiles, workflowFiles, workflowJobs } from './workflow-order.mjs';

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

// #418: the producer-consumer contract of the tag-only release jobs and the npm tarball workflow they call. Each read
// is a file or folder a job uses after its downloads, spelled as the job's run step spells it (`text`, default `path`);
// `external` marks one a script the job runs reads. artifactReadViolations also refuses a download no read covers.
const HANDOFF_READS = [
  { file: 'release.yml', job: 'images', path: 'digests/$arch.txt' },
  { file: 'release.yml', job: 'images', path: 'previous/image-${{ matrix.role }}.txt' },
  { file: 'release.yml', job: 'release', path: 'release-notes.md', text: '--notes-file release-notes.md' },
  { file: 'release.yml', job: 'release', path: 'npm', text: 'verify npm "$VERSION"' },
  { file: 'release.yml', job: 'release', path: 'receipts/image-$role.txt' },
  { file: 'release.yml', job: 'aliases', path: 'image-${{ matrix.role }}.txt' },
  { file: 'npm-tarballs.yml', job: 'consumer', path: 'tests/npm-consumer/.packages', external: true },
  { file: 'npm-tarballs.yml', job: 'adapters', path: 'tests/npm-consumer-adapters/.packages', external: true },
  { file: 'npm-tarballs.yml', job: 'release-install', path: '$RUNNER_TEMP/npm', text: '--packages="$RUNNER_TEMP/npm"' },
  { file: 'npm-tarballs.yml', job: 'assets', path: 'npm', text: 'verify npm "$version"' },
];

const handoffWorkflows = (edit = {}) =>
  ['release.yml', 'npm-tarballs.yml'].map((name) => {
    const file = workflowFiles().find((path) => basename(path) === name);
    const text = readFileSync(file, 'utf8').replaceAll('\r', '');
    if (!edit[name]) return { file, text };
    const [from, to] = edit[name];
    assert.equal(text.split(from).length, 2, `${name} holds ${JSON.stringify(from)} exactly once`);
    return { file, text: text.replace(from, to) };
  });

/** The hand-off and read violations of release.yml and npm-tarballs.yml, after an optional in-memory edit of one. */
const handoffViolations = (edit) => {
  const handoffs = artifactHandoffs(handoffWorkflows(edit));
  return [...handoffs.violations, ...artifactReadViolations(handoffs, HANDOFF_READS)];
};

test('release.yml and npm-tarballs.yml hand off every artifact their consumers read', () => {
  assert.deepEqual(handoffViolations(), []);
  const { downloads } = artifactHandoffs(handoffWorkflows());
  const landed = downloads.map((d) => `${d.job.id}: ${d.landed.map((l) => `${l.upload.job.id}/${l.upload.name} -> ${l.path}`).join(', ')}`);
  assert.deepEqual(landed, [
    'images: build/digest-<role>-<arch> -> digests/<arch>.txt',
    'images: images/image-<role> -> previous/image-<role>.txt',
    'release: preflight/release-notes -> release-notes.md',
    'release: pack/npm-packages -> npm',
    'release: images/image-<role> -> receipts/image-<role>.txt',
    'aliases: images/image-<role> -> image-<role>.txt',
    'consumer: pack/npm-packages -> tests/npm-consumer/.packages',
    'adapters: pack/npm-packages -> tests/npm-consumer-adapters/.packages',
    'release-install: pack/npm-packages -> $RUNNER_TEMP/npm',
    'assets: pack/npm-packages -> npm',
  ]);
});

test('the npm consumer projects read the downloaded tarballs from their .packages folders', () => {
  const runner = readFileSync(join(workflowFiles()[0], '..', '..', '..', 'tests', 'npm-consumer', 'run.mjs'), 'utf8');
  assert.match(runner, /const packed = join\(here, '\.packages'\);/u);
  assert.match(runner, /dir: 'npm-consumer',/u);
  assert.match(runner, /dir: 'npm-consumer-adapters',/u);
  const tarballs = readFileSync(
    workflowFiles().find((file) => basename(file) === 'npm-tarballs.yml'),
    'utf8',
  ).replaceAll('\r', '');
  assert.match(tarballs, /run: node tests\/npm-consumer\/run\.mjs --skip-pack --hono=/u);
  assert.match(tarballs, /run: node tests\/npm-consumer\/run\.mjs --project=adapters --skip-pack/u);
});

// Each spelling change below is made in memory only; the checked-in workflows are untouched.
const MISSPELLINGS = [
  [
    'an upload name (build)',
    'release.yml',
    ['name: digest-${{ matrix.role }}', 'name: digests-${{ matrix.role }}'],
    /pattern 'digest-<role>-\*', which no job it needs uploads/u,
  ],
  [
    'a download pattern (images)',
    'release.yml',
    ['pattern: digest-${{ matrix.role }}-*', 'pattern: digest-${{ matrix.arch }}-*'],
    /pattern 'digest-<arch>-\*', which no job/u,
  ],
  [
    'a download path (images)',
    'release.yml',
    ['path: digests\n', 'path: digest\n'],
    /job images: reads digests\/<arch>\.txt, which no download of the job supplies/u,
  ],
  [
    'a file the consumer reads (images)',
    'release.yml',
    ['cat "digests/$arch.txt"', 'cat "digests/$arch.text"'],
    /reads digests\/<arch>\.txt, but no run step after its download contains/u,
  ],
  [
    'the uploaded digest file (build)',
    'release.yml',
    ['path: ${{ matrix.arch }}.txt', 'path: ${{ matrix.arch }}.digest'],
    /job images: reads digests\/<arch>\.txt, which no download/u,
  ],
  [
    'the written digest file (build)',
    'release.yml',
    ['> "${{ matrix.arch }}.txt"', '> "${{ matrix.arch }}.text"'],
    /uploads '<arch>\.txt' as 'digest-<role>-<arch>', but no earlier step/u,
  ],
  [
    'the receipt upload name (images)',
    'release.yml',
    ['          name: image-${{ matrix.role }}\n          path: image-', '          name: images-${{ matrix.role }}\n          path: image-'],
    /job aliases: step \d+: downloads name 'image-<role>', which no job it needs uploads/u,
  ],
  [
    'the written receipt with an extra suffix (images)',
    'release.yml',
    ['> "image-${{ matrix.role }}.txt"', '> "image-${{ matrix.role }}.txt.bak"'],
    /uploads 'image-<role>\.txt' as 'image-<role>', but no earlier step/u,
  ],
  [
    'a receipt read with an extra suffix (release)',
    'release.yml',
    ['cat "receipts/image-$role.txt"', 'cat "receipts/image-$role.txt.bak"'],
    /reads receipts\/image-<role>\.txt, but no run step/u,
  ],
  [
    'a receipt read with a variable suffix (release)',
    'release.yml',
    ['cat "receipts/image-$role.txt"', 'cat "receipts/image-$role.txt$suffix"'],
    /reads receipts\/image-<role>\.txt, but no run step/u,
  ],
  [
    'a receipt read from a different directory (aliases)',
    'release.yml',
    ['cat "image-${{ matrix.role }}.txt"', 'cat "previous/image-${{ matrix.role }}.txt"'],
    /job aliases: reads image-<role>\.txt, but no run step/u,
  ],
  [
    'the receipts path (release)',
    'release.yml',
    ['path: receipts', 'path: receipt'],
    /job release: reads receipts\/image-<role>\.txt, which no download/u,
  ],
  [
    'the receipt the aliases read',
    'release.yml',
    ['cat "image-${{ matrix.role }}.txt"', 'cat "image-${{ matrix.role }}.text"'],
    /job aliases: reads image-<role>\.txt, but no run step/u,
  ],
  [
    'the release-notes upload name (preflight)',
    'release.yml',
    ['name: release-notes\n          path: release-notes.md', 'name: release-note\n          path: release-notes.md'],
    /job release: step \d+: downloads name 'release-notes', which no job it needs uploads/u,
  ],
  [
    'the release-notes download name (release)',
    'release.yml',
    ['name: release-notes\n      - uses', 'name: releasenotes\n      - uses'],
    /downloads name 'releasenotes'/u,
  ],
  [
    'the notes file the release reads',
    'release.yml',
    ['--notes-file release-notes.md', '--notes-file release_notes.md'],
    /reads release-notes\.md, but no run step/u,
  ],
  [
    'the npm-packages upload name (npm-tarballs pack)',
    'npm-tarballs.yml',
    [
      'name: npm-packages\n          path: ${{ runner.temp }}/npm\n          if-no',
      'name: npm-package\n          path: ${{ runner.temp }}/npm\n          if-no',
    ],
    /release\.yml: job release: step \d+: downloads name 'npm-packages', which no job it needs uploads/u,
  ],
  [
    'the npm-packages download path (release)',
    'release.yml',
    ['path: npm\n', 'path: npms\n'],
    /job release: reads npm, which no download of the job supplies/u,
  ],
  [
    'the npm-packages upload path (npm-tarballs pack)',
    'npm-tarballs.yml',
    ['path: ${{ runner.temp }}/npm\n          if-no', 'path: ${{ runner.temp }}/nmp\n          if-no'],
    /uploads '\$RUNNER_TEMP\/nmp' as 'npm-packages', but no earlier step/u,
  ],
  [
    'the jobs the aliases need',
    'release.yml',
    ['needs: [preflight, release]\n', 'needs: [preflight]\n'],
    /job aliases: step \d+: downloads name 'image-<role>', which no job it needs uploads/u,
  ],
];

for (const [what, file, edit, expected] of MISSPELLINGS) {
  test(`the hand-off contract refuses a misspelling of ${what}`, () => {
    const violations = handoffViolations({ [file]: edit });
    assert.ok(
      violations.some((violation) => expected.test(violation)),
      `expected ${expected} among:\n${violations.join('\n') || '(none)'}`,
    );
  });
}

test('artifactHandoffs reads needs lists, reusable workflows, unmerged patterns and the workspace path', () => {
  const caller = {
    file: 'caller.yml',
    text: `on: push
jobs:
  pack:
    uses: ./.github/workflows/called.yml
  use:
    needs:
      - pack
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v8
        with:
          pattern: "tar-*"   # every tarball
          path: \${{ github.workspace }}/in/
      - run: ls in/tar-one/one.tgz
`,
  };
  const called = {
    file: 'called.yml',
    text: `on: workflow_call
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: touch out/one.tgz
      - uses: actions/upload-artifact@v7
        with:
          name: tar-one
          path: out/one.tgz
`,
  };
  const handoffs = artifactHandoffs([caller, called]);
  assert.deepEqual(handoffs.violations, []);
  assert.deepEqual(
    handoffs.downloads[0].landed.map((landed) => landed.path),
    ['in/tar-one/one.tgz'],
  );
  assert.deepEqual(artifactReadViolations(handoffs, [{ file: 'caller.yml', job: 'use', path: 'in/tar-one/one.tgz' }]), []);
  assert.match(artifactHandoffs([caller]).violations[0], /calls \.\/\.github\/workflows\/called\.yml, which is not among the workflows checked/u);
});

test('the command line checks the hand-offs of the repository workflows', () => {
  const run = spawnSync(process.execPath, [join(workflowFiles()[0], '..', '..', '..', 'scripts', 'workflow-order.mjs')], { encoding: 'utf-8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /checkout order and artifact hand-offs: \d+ workflow files checked/u);
});
