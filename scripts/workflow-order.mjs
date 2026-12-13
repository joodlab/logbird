#!/usr/bin/env node
// Guards the GitHub Actions workflows in two ways. The step order: `actions/checkout` cleans the workspace by default,
// so a checkout that runs after a step which downloaded or wrote files deletes them. That is how the v0.4.0 release run
// failed (the image publish jobs downloaded the platform digests, then a sparse checkout removed them). The artifact
// hand-offs (#418): every download-artifact must receive an upload-artifact of a job it needs; the test also checks that
// the files each consumer reads land where the download puts them.
//
//   node scripts/workflow-order.mjs [workflow.yml ...]
//     Checks the given files (default: every file in .github/workflows) with the reusable workflows they call, prints
//     each violation, and exits 1 on any.
//
// Node built-ins only. The parser reads the layout these workflows use (two-space indents: `jobs:` at column 0, job ids
// at 2, `steps:` at 4, step items at 6); it fails on a job whose steps it cannot find rather than passing silently.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The jobs of a workflow, each with its steps as raw text blocks, in order. */
export function workflowJobs(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const jobs = [];
  let inJobs = false;
  let job;
  let inSteps = false;
  let inNeeds = false;
  let step;
  const endStep = () => {
    if (step && job) job.steps.push(step.join('\n'));
    step = undefined;
  };
  for (const line of lines) {
    // Comments and blank lines (at any indent) carry no structure; skipping them keeps a column-0 comment between jobs
    // from ending the jobs map.
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) {
      endStep();
      inSteps = false;
      inJobs = /^jobs:\s*$/.test(line);
      job = undefined;
      continue;
    }
    if (!inJobs) continue;
    const jobId = /^ {2}(["']?)([A-Za-z0-9_-]+)\1:\s*(?:#.*)?$/.exec(line);
    if (jobId) {
      endStep();
      inSteps = false;
      inNeeds = false;
      job = { id: jobId[2], steps: [], hasSteps: false, reusable: false, needs: [] };
      jobs.push(job);
      continue;
    }
    if (!job) continue;
    if (/^ {4}\S/.test(line)) {
      endStep();
      inSteps = /^ {4}steps:\s*(?:#.*)?$/.test(line);
      inNeeds = false;
      if (inSteps) job.hasSteps = true;
      const uses = /^ {4}uses:\s*(["']?)([^\s#"']+)\1/.exec(line);
      if (uses) {
        job.reusable = true;
        job.workflow = uses[2];
      }
      const needs = /^ {4}needs:\s*(.*?)\s*(?:#.*)?$/.exec(line);
      if (needs) {
        inNeeds = needs[1] === '';
        job.needs = needs[1]
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map((id) => id.trim().replace(/^(["'])(.*)\1$/, '$2'))
          .filter(Boolean);
      }
      continue;
    }
    if (inNeeds) {
      const item = /^ {6}- (["']?)([A-Za-z0-9_-]+)\1\s*(?:#.*)?$/.exec(line);
      if (item) job.needs.push(item[2]);
      continue;
    }
    if (!inSteps) continue;
    if (/^ {6}- /.test(line)) {
      endStep();
      step = [line];
    } else if (step) {
      step.push(line);
    }
  }
  endStep();
  return jobs;
}

const usesOf = (step) => /^\s*(?:- )?uses:\s*(["']?)([^\s#"']+)\1/m.exec(step)?.[2] ?? '';
const isCheckout = (step) => /^actions\/checkout@/.test(usesOf(step));

/** Why a step leaves files in the workspace that a later checkout would delete, or undefined when it does not. */
export function producesFiles(step) {
  const uses = usesOf(step);
  if (/^actions\/download-artifact@/.test(uses)) return 'downloads artifacts';
  if (/^actions\/(cache|upload-artifact)@/.test(uses)) return;
  const run = /^\s*(?:- )?run:\s*(.*)$/m.exec(step);
  if (!run) return;
  const body = step.slice(run.index);
  // Writes that stay outside the workspace (step outputs, the summary, /dev/null, the runner's temp folder) are fine.
  const writes = body
    .split('\n')
    .flatMap((line) => [...line.matchAll(/(?:^|[^0-9&<>|])>>?\s*("?)([^\s"|;&)]+)\1/g)].map((match) => match[2]))
    .filter(
      (target) => !/^(?:"?\$\{?GITHUB_(?:OUTPUT|STEP_SUMMARY|ENV|PATH)\}?"?|\/dev\/(?:null|stderr|stdout)|&\d|"?\$\{?RUNNER_TEMP\}?.*)$/.test(target),
    );
  if (writes.length) return `writes ${writes.join(', ')}`;
  if (/(?:^|[\s;&|(])(?:mkdir|cp|mv|touch|tee|curl\s[^\n]*-[A-Za-z]*[oO]|wget|tar\s[^\n]*-?x|unzip|gh\s+(?:release|run)\s+download)\b/m.test(body))
    return 'creates files';
}

/** Every checkout that follows a step which produced files in the same job. */
export function checkoutOrderViolations(text, file = 'workflow') {
  const violations = [];
  const jobs = workflowJobs(text);
  if (jobs.length === 0) violations.push(`${file}: no jobs found (the order check cannot read this workflow)`);
  for (const job of jobs) {
    if (job.reusable) continue;
    if (!job.hasSteps || job.steps.length === 0) {
      violations.push(`${file}: job ${job.id}: no steps found (the order check cannot read this job)`);
      continue;
    }
    let producer;
    job.steps.forEach((step, index) => {
      if (isCheckout(step)) {
        if (producer) {
          violations.push(
            `${file}: job ${job.id}: step ${index + 1} (actions/checkout) runs after step ${producer.index + 1}, which ${producer.reason}; checkout cleans the workspace and would delete them. Move the checkout first.`,
          );
        }
        return;
      }
      const reason = producesFiles(step);
      if (reason && !producer) producer = { index, reason };
    });
  }
  return violations;
}

// Artifact hand-offs (#418). The jobs of a release that runs only on a tag pass files to each other through artifacts;
// a producer and a consumer that spell an artifact name or a path differently fail only on a real release. These
// functions pair every download-artifact with the upload-artifact steps of the jobs it needs, and work out where the
// downloaded files land, so a test can check that the files the consumer reads are there.

/**
 * One spelling for the names and paths both sides use: `${{ matrix.role }}`, `$role` and `${role}` become `<role>`,
 * `${{ runner.temp }}` and `${RUNNER_TEMP}` become `$RUNNER_TEMP`, and the workspace prefix and a leading `./` go.
 */
function template(text) {
  return text
    .replace(/\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g, '<$1>')
    .replace(/\$\{\{\s*runner\.temp\s*\}\}|\$\{RUNNER_TEMP\}/g, '$RUNNER_TEMP')
    .replace(/(?:\$\{\{\s*github\.workspace\s*\}\}|\$\{?GITHUB_WORKSPACE\}?)\//g, '')
    .replace(/\$\{([a-z_][a-z0-9_]*)\}|\$([a-z_][a-z0-9_]*)/g, (_, braced, bare) => `<${braced ?? bare}>`);
}

const normalPath = (path) =>
  template(path)
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '') || '.';

/** The `with:` inputs of a step, unquoted. A block value keeps its `|` or `>` marker so callers can refuse it. */
function stepInputs(step) {
  const inputs = {};
  let parent;
  let child;
  for (const line of step.split('\n')) {
    const indent = /^ */.exec(line)[0].length;
    if (parent === undefined) {
      if (/^\s*(?:- )?with:\s*(?:#.*)?$/.test(line)) parent = line.trimStart().startsWith('- ') ? indent + 2 : indent;
      continue;
    }
    if (indent <= parent) break;
    child ??= indent;
    const input = indent === child && /^\s*([A-Za-z0-9_-]+):\s*(.*?)\s*$/.exec(line);
    if (input) inputs[input[1]] = input[2].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
  }
  return inputs;
}

const scriptOf = (step) => {
  const run = /^\s*(?:- )?run:\s*(.*)$/m.exec(step);
  return run ? step.slice(run.index) : '';
};
const looksLikeFile = (path) => /\.[A-Za-z0-9]+$/.test(path.split('/').at(-1));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Match a complete path or command fragment. A path under previous/ or with a .bak suffix is a different file.
const mentionsOperand = (script, text) => new RegExp(`(?:^|[\\s"'=(;|&])(?:\\./)?${escapeRegExp(text)}(?=$|[\\s"');|&])`).test(script);
/** Whether a download's `pattern` (or its `name`, or neither: every artifact) selects an upload's name. */
const selects = (download, name) =>
  download.pattern !== undefined
    ? new RegExp(`^${download.pattern.split('*').map(escapeRegExp).join('.*')}$`).test(name)
    : download.name === undefined || download.name === name;

/**
 * Every artifact upload and download of the given workflows ({ file, text } each; the reusable workflows their jobs call
 * by local path must be among them), with the uploads each download receives, where its files land, and every
 * hand-off that cannot work.
 */
export function artifactHandoffs(workflows) {
  const violations = [];
  const parsed = workflows.map(({ file, text }) => ({ file, jobs: workflowJobs(text) }));
  const byName = new Map(parsed.map((workflow) => [basename(workflow.file), workflow]));
  const transfers = parsed.flatMap(({ file, jobs }) =>
    jobs.flatMap((job) =>
      job.steps.flatMap((step, index) => {
        const action = /^actions\/(upload|download)-artifact@/.exec(usesOf(step))?.[1];
        if (!action) return [];
        const inputs = stepInputs(step);
        const where = `${file}: job ${job.id}: step ${index + 1}`;
        for (const key of ['name', 'pattern', 'path']) {
          if (inputs[key] !== undefined && /^[|>]/.test(inputs[key]))
            violations.push(`${where}: a block ${key} cannot be checked; write it on one line`);
        }
        return [
          {
            action,
            file,
            job,
            index,
            where,
            name: inputs.name === undefined ? undefined : template(inputs.name),
            pattern: inputs.pattern === undefined ? undefined : template(inputs.pattern),
            path: normalPath(inputs.path ?? '.'),
            merge: inputs['merge-multiple'] === 'true',
            optional: /^\s*continue-on-error:\s*true\b/m.test(step),
            external: inputs['run-id'] !== undefined,
          },
        ];
      }),
    ),
  );
  const uploads = transfers.filter((transfer) => transfer.action === 'upload');
  /** The uploads a job makes, with those of the workflow it calls. */
  const uploadsOf = (file, job) => {
    if (!job.workflow) return uploads.filter((upload) => upload.file === file && upload.job === job);
    const called = job.workflow.startsWith('./') ? byName.get(basename(job.workflow)) : undefined;
    return called ? uploads.filter((upload) => upload.file === called.file) : [];
  };
  const downloads = [];
  for (const { file, jobs } of parsed) {
    const jobById = new Map(jobs.map((job) => [job.id, job]));
    for (const job of jobs) {
      for (const id of job.needs) if (!jobById.has(id)) violations.push(`${file}: job ${job.id}: needs ${id}, which is not a job of this workflow`);
      if (job.workflow?.startsWith('./') && !byName.has(basename(job.workflow))) {
        violations.push(`${file}: job ${job.id}: calls ${job.workflow}, which is not among the workflows checked`);
      }
    }
    const ancestors = (job, seen = new Set()) => {
      for (const id of job.needs) {
        const needed = jobById.get(id);
        if (needed && !seen.has(needed)) {
          seen.add(needed);
          ancestors(needed, seen);
        }
      }
      return seen;
    };
    for (const download of transfers.filter((transfer) => transfer.action === 'download' && transfer.file === file)) {
      if (download.external) continue;
      const candidates = [...ancestors(download.job)].flatMap((job) => uploadsOf(file, job));
      // An optional download of the job's own upload reads what an earlier attempt of the same run left.
      if (download.optional) candidates.push(...uploadsOf(file, download.job));
      const received = candidates.filter((upload) => upload.name !== undefined && selects(download, upload.name));
      const label = download.pattern !== undefined ? `pattern '${download.pattern}'` : `name '${download.name ?? '*'}'`;
      if (received.length === 0) {
        const offered = [...new Set(candidates.map((upload) => upload.name))].join(', ') || 'none';
        violations.push(`${download.where}: downloads ${label}, which no job it needs uploads (they upload: ${offered})`);
      }
      const multiple = download.pattern !== undefined || download.name === undefined;
      const landed = received.map((upload) => {
        const folder = multiple && !download.merge ? `${download.path}/${upload.name}` : download.path;
        const isFile = looksLikeFile(upload.path);
        const path = isFile ? `${folder}/${upload.path.split('/').at(-1)}` : folder;
        return { path: path.replace(/^\.\//, ''), file: isFile, upload };
      });
      downloads.push({ ...download, received, landed });
    }
  }
  // An upload another job receives must name a path an earlier step of its job wrote or named.
  for (const upload of new Set(downloads.flatMap((download) => download.received))) {
    const earlier = upload.job.steps.slice(0, upload.index).map((step) => template(scriptOf(step)));
    if (!earlier.some((script) => mentionsOperand(script, upload.path))) {
      violations.push(`${upload.where}: uploads '${upload.path}' as '${upload.name}', but no earlier step of the job writes or names it`);
    }
  }
  return { downloads, violations };
}

/**
 * The consumer side of the hand-offs: each read ({ file, job, path, text?, external? }) names a path a job uses after
 * its downloads. `path` must lie under where a download of that job lands its files, and `text` (default: the path)
 * must appear in a run step after that download, unless `external` says a script the job runs reads it. Every
 * download of the workflows named in `reads` must be covered by a read, so a new hand-off needs one.
 */
export function artifactReadViolations({ downloads }, reads) {
  const violations = [];
  const covered = new Set();
  for (const read of reads) {
    const path = normalPath(read.path);
    const where = `${read.file}: job ${read.job}: reads ${path}`;
    const candidates = downloads.filter((download) => basename(download.file) === read.file && download.job.id === read.job);
    if (candidates.length === 0) {
      violations.push(`${where}, but the job downloads no artifact`);
      continue;
    }
    const supplier = candidates.find((download) =>
      download.landed.some((landed) => path === landed.path || (!landed.file && (landed.path === '.' || path.startsWith(`${landed.path}/`)))),
    );
    if (!supplier) {
      const lands = candidates.flatMap((download) => download.landed.map((landed) => landed.path + (landed.file ? '' : '/'))).join(', ') || 'nothing';
      violations.push(`${where}, which no download of the job supplies (they land: ${lands})`);
      continue;
    }
    covered.add(supplier);
    if (read.external) continue;
    const text = template(read.text ?? read.path);
    if (!supplier.job.steps.slice(supplier.index + 1).some((step) => mentionsOperand(template(scriptOf(step)), text))) {
      violations.push(`${where}, but no run step after its download contains '${text}'`);
    }
  }
  const files = new Set(reads.map((read) => read.file));
  for (const download of downloads) {
    if (files.has(basename(download.file)) && !covered.has(download)) violations.push(`${download.where}: no read covers this download`);
  }
  return violations;
}

export function workflowFiles(dir = join(repo, '.github', 'workflows')) {
  return readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => join(dir, name));
}

function main(...files) {
  const targets = files.length ? files.map((file) => resolve(file)) : workflowFiles();
  const workflows = targets.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  // The hand-off check also reads the reusable workflows the given ones call.
  const called = workflows
    .flatMap(({ text }) => workflowJobs(text).map((job) => job.workflow ?? ''))
    .filter((path) => path.startsWith('./'))
    .map((path) => resolve(repo, path))
    .filter((file, index, all) => !targets.includes(file) && all.indexOf(file) === index);
  const violations = [
    ...workflows.flatMap(({ file, text }) => checkoutOrderViolations(text, file)),
    ...artifactHandoffs([...workflows, ...called.map((file) => ({ file, text: readFileSync(file, 'utf8') }))]).violations,
  ];
  for (const violation of violations) console.error(violation);
  if (violations.length) process.exit(1);
  console.log(`checkout order and artifact hand-offs: ${targets.length} workflow files checked`);
}

const invoked = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (invoked === realpathSync(fileURLToPath(import.meta.url))) main(...process.argv.slice(2));
