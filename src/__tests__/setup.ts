import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Tests create throwaway repositories, so they must not use the Git config of
// the machine running them, such as a global core.hooksPath that rejects test
// commits. simple-git drops GIT_CONFIG_GLOBAL, so point HOME at an empty
// directory instead, and drop config passed through the environment, which
// outranks every config file.
process.env.HOME = mkdtempSync(join(tmpdir(), 'craft-test-home-'));
delete process.env.XDG_CONFIG_HOME;
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) {
    delete process.env[key];
  }
}
