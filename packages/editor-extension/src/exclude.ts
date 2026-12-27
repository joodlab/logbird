import { type Edit, modify } from 'jsonc-parser';

/** The edits that add an exclusion to the text of a `logbird.config.json` and leave the rest as it is. */
export function excludeEdits(config: string, item: string, reason: string): Edit[] {
  const indent = /^[ \t]+/m.exec(config)?.[0] ?? '  ';
  return modify(
    config,
    ['exclude', -1],
    { item, reason },
    { isArrayInsertion: true, formattingOptions: { insertSpaces: !indent.includes('\t'), tabSize: indent.length } },
  );
}
