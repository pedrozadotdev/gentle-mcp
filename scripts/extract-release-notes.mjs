#!/usr/bin/env node
/**
 * Extracts one version section from CHANGELOG.md for a GitHub Release note.
 *
 * Usage: node extract-release-notes.mjs <tag-or-version> <changelog> <output>
 *
 * The tag may carry a leading `v`; the section starts at a `## [<version>]`
 * heading and ends before the next `## [` heading.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

function fail(message, exitCode = 1) {
  process.stderr.write(`extract-release-notes: ${message}\n`);
  process.exitCode = exitCode;
  return null;
}

function main(argv) {
  const [tagArg, changelogPath = 'CHANGELOG.md', outputPath] = argv;
  if (tagArg === undefined || tagArg === '' || outputPath === undefined) {
    return fail('usage: extract-release-notes.mjs <tag-or-version> [changelog] <output>', 2);
  }

  const version = tagArg.replace(/^v/, '');
  let text;
  try {
    text = readFileSync(changelogPath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`could not read ${changelogPath}: ${detail}`);
  }

  const marker = `## [${version}]`;
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith(marker));
  if (start < 0) {
    return fail(`${changelogPath} has no section for ${JSON.stringify(marker)}`);
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## [')) {
      end = index;
      break;
    }
  }
  const notes = `${lines.slice(start, end).join('\n').trim()}\n`;
  try {
    writeFileSync(outputPath, notes, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(`could not write ${outputPath}: ${detail}`);
  }
  return true;
}

const result = main(process.argv.slice(2));
if (result === null) {
  process.exit(process.exitCode ?? 1);
}
