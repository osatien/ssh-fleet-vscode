const vscode = require('vscode');

function getRunnerBackend() {
  const runner = vscode.workspace.getConfiguration().get('ssh-fleet.commandRunner');
  return runner || 'background';
}
