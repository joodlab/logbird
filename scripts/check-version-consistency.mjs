import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function checkVersions(manifests, tag) {
  const version = manifests.find(([file]) => file === 'package.json')?.[1].version;
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version ?? '')) throw new Error('Root version must be X.Y.Z.');
  if (tag !== undefined && tag !== `v${version}`) throw new Error(`Tag ${tag} must match v${version}.`);
  const mismatches = manifests.filter(([, manifest]) => manifest.version !== version).map(([file]) => file);
  if (mismatches.length) throw new Error(`Package versions must all equal ${version}: ${mismatches.join(', ')}`);
  return version;
}

/** Reads the .NET SDK version from an MSBuild props file (`<VersionPrefix>X.Y.Z</VersionPrefix>`). */
export function msbuildVersion(text) {
  const matches = [...text.matchAll(/<VersionPrefix>\s*([^<\s]*)\s*<\/VersionPrefix>/g)];
  return matches.length === 1 ? matches[0][1] : undefined;
}

export const DOTNET_VERSION_FILE = 'sdks/dotnet/Directory.Build.props';

/** Reads the Python SDK version from its one-line module (`__version__ = "X.Y.Z"`). */
export function pythonVersion(text) {
  return /^__version__ = "([^"]*)"\s*$/.exec(text)?.[1];
}

export const PYTHON_VERSION_FILE = 'sdks/python/src/logbird/_version.py';

export function repositoryVersion(tag) {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'package.json', '**/package.json'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const tracked = (file) => execFileSync('git', ['ls-files', '--', file], { encoding: 'utf8' }).trim() !== '';
  return checkVersions(
    [
      ...files.map((file) => [file, JSON.parse(readFileSync(file, 'utf8'))]),
      ...(tracked(DOTNET_VERSION_FILE) ? [[DOTNET_VERSION_FILE, { version: msbuildVersion(readFileSync(DOTNET_VERSION_FILE, 'utf8')) }]] : []),
      ...(tracked(PYTHON_VERSION_FILE) ? [[PYTHON_VERSION_FILE, { version: pythonVersion(readFileSync(PYTHON_VERSION_FILE, 'utf8')) }]] : []),
    ],
    tag,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(repositoryVersion(process.argv[2]));
}
