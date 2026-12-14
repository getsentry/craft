import { Argv, CommandBuilder } from 'yargs';

import { getAffectedWorkspaces } from '../../utils/affectedWorkspaces';
import { getGitClient } from '../../utils/git';
import { setGitHubActionsOutput } from '../../utils/helpers';
import { formatJson } from '../../utils/strings';

export const command = ['affected'];
export const description =
  'List the release workspaces that changes since a revision affect, as a JSON array';

export const builder: CommandBuilder = (yargs: Argv) =>
  yargs
    .option('base', {
      description:
        'Revision to compare against. Empty, or not a commit in the repository, lists every workspace.',
      type: 'string',
      demandOption: true,
    })
    .option('head', {
      description: 'Revision with the changes',
      type: 'string',
      default: 'HEAD',
    });

export async function handler(argv: { [argName: string]: any }): Promise<void> {
  const workspaces = await getAffectedWorkspaces(
    await getGitClient(),
    argv.base as string,
    argv.head as string,
  );
  setGitHubActionsOutput('workspaces', JSON.stringify(workspaces));
  console.log(formatJson(workspaces));
}
