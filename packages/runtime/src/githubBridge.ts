import type { EvaApiClient } from '@eva/github';
import type { GitHubBridge } from '@eva/tools';

export function createGitHubBridge(client: EvaApiClient): GitHubBridge {
  return {
    listRepositories: () => client.listRepositories(),
    createPullRequest: (input) => client.createPullRequest(input),
    getPullRequest: (input) => client.getPullRequest(input),
    listPullRequests: (input) => client.listPullRequests(input),
    listPullRequestFiles: (input) => client.listPullRequestFiles(input),
  };
}
