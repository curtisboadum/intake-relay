// Generate the n8n workflow contract fragment from the canonical contract.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACT_PATH = join(root, '01_contract/intake.state.json');
const FRAGMENT_PATH = join(root, 'workflows/contract.fragment.json');

export function buildFragment(contract) {
  return JSON.parse(JSON.stringify(contract));
}

function main() {
  const contract = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));
  const json = `${JSON.stringify(buildFragment(contract), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (readFileSync(FRAGMENT_PATH, 'utf8') !== json) {
      console.error('contract fragment drift: run node scripts/generate_workflow_contract.mjs');
      process.exit(1);
    }
    console.log('contract fragment parity: ok');
    return;
  }
  writeFileSync(FRAGMENT_PATH, json);
  console.log('wrote workflows/contract.fragment.json');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
