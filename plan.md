1. **Add `ssh-fleet.commandRunner` setting in `package.json`**:
   - Add this property to allow users to switch the execution backend from `background` (current behavior) to `vscode-terminal`, `tmux`, or `zellij`.

2. **Create a `CommandRunner` factory or dispatcher in `src/features/commandRunner.ts`** (or a similar module):
   - It will check the `ssh-fleet.commandRunner` setting.
   - If `background`: uses the current `runRemoteCommand` (ssh2 exec).
   - If `vscode-terminal`: it will look for an existing VS Code terminal for the server (by calling `vscode.window.terminals.find(...)` or via our terminal registry in `CommandContext`), or use `cmdOpenTerminal` to create one, and then use `terminal.sendText(cmd, true)`.
   - If `tmux`: it will spawn a local `tmux send-keys` command pointing to a predefined session/window/pane per server.
   - If `zellij`: it will spawn a `zellij action write-chars` or similar command.

3. **Modify `src/features/broadcast.ts` and `src/features/taskRunner.ts` to use this new dispatcher**:
   - Pass the necessary `CommandContext` or `terminals: Map<string, vscode.Terminal>` to `broadcastCommand` and `runTaskOnServers`.
   - Instead of calling `runRemoteCommand` directly, it will use the `CommandRunner` dispatcher.
   - Note: Since terminal/tmux/zellij execution isn't streamable to our output panel in the same way, we might need to handle the UI differently (e.g., skip waiting for `exitCode` and stream output, and simply return success for dispatching the command).

4. **Verify the implementation**:
   - Check that `background` execution still works perfectly.
   - Check that `vscode-terminal` creates/focuses terminals and runs the commands on them simultaneously.
   - (Optional but recommended) Verify `tmux`/`zellij` by testing locally using `child_process.exec`.

5. **Complete pre-commit steps**.
