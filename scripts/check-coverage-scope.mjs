import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function collectLibrarySources(directory = 'lib') {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return collectLibrarySources(path);
    return entry.isFile() && entry.name.endsWith('.mjs') ? [path] : [];
  });
}

function normalizeReportPath(path) {
  const normalized = path.replaceAll('\\', sep);
  return (isAbsolute(normalized) ? relative(root, normalized) : normalized).replace(/^\.\//, '');
}

function reportFailure(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

const sources = ['client.js', 'index.js', ...collectLibrarySources()].sort();
const [command, input] = process.argv.slice(2);

if (command === '--list' && input === undefined) {
  process.stdout.write(`${JSON.stringify(sources, null, 2)}\n`);
} else if (command === '--check' && input) {
  try {
    const report = JSON.parse(readFileSync(resolve(root, input), 'utf8'));
    const reportFiles = new Set(Object.keys(report).filter((path) => path !== 'total').map(normalizeReportPath));
    const missing = sources.filter((source) => !reportFiles.has(source));
    if (missing.length) {
      for (const source of missing) reportFailure(`Missing runtime source: ${source}`);
    } else {
      process.stdout.write(`Coverage report contains all ${sources.length} runtime source files.\n`);
    }
  } catch (error) {
    reportFailure(`Cannot validate coverage report: ${error.message}`);
  }
} else {
  reportFailure('Usage: node scripts/check-coverage-scope.mjs --list | --check <coverage-summary.json>');
}
