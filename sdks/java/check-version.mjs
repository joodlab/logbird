// Fails when a stated version of the Java SDK differs from its Maven coordinates, or is not a local snapshot.
// Usage, from anywhere: node sdks/java/check-version.mjs
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const COORDINATES = /<artifactId>logbird-sdk<\/artifactId>\s*<version>([^<]+)<\/version>/;

const pom = read('pom.xml');
const example = read('../../examples/spring-boot/pom.xml');
const version = pom.match(COORDINATES)?.[1];
const stated = {
  'Transport.VERSION, sent as X-Logbird-SDK': read('src/main/java/com/joodlab/logbird/Transport.java').match(/String VERSION = "([^"]+)"/)?.[1],
  'sdks/java/README.md': read('README.md').match(COORDINATES)?.[1],
  'examples/spring-boot/pom.xml': example.match(COORDINATES)?.[1],
};

const problems = Object.entries(stated)
  .filter(([, found]) => found !== version)
  .map(([where, found]) => `${where} has ${found ?? 'no version'}, sdks/java/pom.xml has ${version ?? 'no version'}`);
// The SDK has no release process. Remove these two checks together with adding one.
if (!version?.endsWith('-SNAPSHOT')) {
  problems.push(`sdks/java/pom.xml has ${version ?? 'no version'}, which is not a -SNAPSHOT`);
}
for (const [path, text] of Object.entries({ 'sdks/java/pom.xml': pom, 'examples/spring-boot/pom.xml': example })) {
  if (!text.includes('<maven.deploy.skip>true</maven.deploy.skip>')) {
    problems.push(`${path} does not set maven.deploy.skip`);
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`Java SDK ${version}: a local snapshot, the same version everywhere`);
