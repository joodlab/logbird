import { NO_RELEASES } from '../lib/releases';

/**
 * Words of /changelog. Brief: marketing/copy/changelog.md. The releases come from GitHub and CHANGELOG.md
 * (src/lib/releases.ts) and the build log from src/lib/publications.ts. Inline marks: `code` and **bold**.
 */
export const changelog = {
  releases: {
    title: 'Changelog',
    /** Screen-reader prefix before each version number. */
    versionPrefix: 'Version ',
    notesLink: 'Release notes and upgrade steps',
    notesLabel: (version: string) => `Release notes and upgrade steps for ${version}`,
    empty: `${NO_RELEASES} The first release will list everything since the start of the project.`,
  },
  buildLog: {
    title: 'Build log',
  },
} as const;
