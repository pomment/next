import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The root postinstall's Coding Agent skill step: runs `bun run skills:sync`
 * in a local git checkout.
 *
 * It skips CI and copies without a .git (source archives), where no agent
 * reads the result, and a failed sync only warns: agent skills must not fail
 * `bun install` when GitHub is unreachable. Production installs pass
 * `--ignore-scripts` (see DEPLOYMENT.md), so a deployed checkout never syncs.
 */

const root = resolve(import.meta.dirname, '..');

if (process.env.CI) {
  console.log('skills-postinstall: skipped in CI; run `bun run skills:sync` to install agent skills');
} else if (!existsSync(join(root, '.git'))) {
  console.log(
    'skills-postinstall: skipped outside a local git checkout; run `bun run skills:sync` to install agent skills',
  );
} else {
  const sync = spawnSync(process.execPath, ['run', 'skills:sync'], { cwd: root, stdio: 'inherit' });
  if (sync.status !== 0) {
    const reason = sync.error === undefined ? `exit status ${String(sync.status)}` : String(sync.error);
    console.warn(`skills-postinstall: skills:sync failed (${reason})`);
    console.warn('skills-postinstall: install continues; fix the above and run `bun run skills:sync`');
  }
}
