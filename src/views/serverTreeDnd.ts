import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AppConfig, ServerConfig } from '../config/types.js';
import type { SelectionState } from '../state/selection.js';
import type { TreeNode } from './serverTreeItem.js';
import { log } from '../util/logger.js';

/**
 * Drag-and-drop controller for the Servers tree — accepts files dragged
 * from the OS file manager or the VSCode Explorer and hands them to the
 * upload flow. This is the NO-size-limit drop path: tree drops are
 * handled by VSCode's privileged workbench (not a sandboxed webview),
 * so the extension receives real filesystem paths — or, worst case,
 * raw bytes directly in the extension host — and reads from disk
 * without any base64/postMessage detour.
 *
 * Targets are ALWAYS the ticked (checkbox) selection, regardless of
 * which row the files landed on — same target model as running a
 * command, and immune to the drop landing on the wrong row mid-drag.
 * (The dest-confirmation prompt that follows names the server count,
 * so a surprising target set is still caught before anything uploads.)
 */
export class ServerTreeDropController implements vscode.TreeDragAndDropController<TreeNode> {
  // 'files' is the special mime that opts a tree into receiving
  // OS-level file drops; 'text/uri-list' covers Explorer drags.
  readonly dropMimeTypes = ['files', 'text/uri-list'];
  readonly dragMimeTypes: string[] = [];

  constructor(
    private readonly getConfig: () => AppConfig,
    private readonly selection: SelectionState,
    private readonly onDrop: (servers: ServerConfig[], localPaths: string[]) => Promise<void>
  ) {}

  async handleDrop(
    _target: TreeNode | undefined,
    dataTransfer: vscode.DataTransfer
  ): Promise<void> {
    // Resolve targets BEFORE staging anything: dropping with nothing
    // ticked is the common mistake, and bailing here means no temp dir
    // was created that an early return could leak.
    const servers = this.resolveTargets();
    if (servers.length === 0) {
      void vscode.window.showWarningMessage(
        'SSH Fleet: tick the servers to upload to first, then drop the files.'
      );
      return;
    }

    const paths: string[] = [];
    let tmpDir: string | undefined;
    // ONE try/finally around staging AND upload — an exception while
    // staging bytes, or any early return below, must still clean up.
    try {
      const uriItem = dataTransfer.get('text/uri-list');
      if (uriItem) {
        const text = await uriItem.asString();
        for (const line of text.split(/\r?\n/)) {
          const s = line.trim();
          if (!s || s.startsWith('#')) continue;
          try {
            const uri = vscode.Uri.parse(s, true);
            if (uri.scheme === 'file') paths.push(uri.fsPath);
          } catch {
            // non-URI junk in the list — skip
          }
        }
      }

      // OS file drops arrive as DataTransferFile items. On desktop these
      // carry the real path (uri); if a platform ever omits it, fall back
      // to staging the bytes — still extension-host memory, no base64.
      const files: vscode.DataTransferFile[] = [];
      dataTransfer.forEach(item => {
        const f = item.asFile();
        if (f) files.push(f);
      });
      for (const f of files) {
        if (f.uri?.scheme === 'file') {
          paths.push(f.uri.fsPath);
        } else {
          if (!tmpDir) tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ssh-fleet-drop-'));
          const local = path.join(tmpDir, path.basename(f.name || 'upload'));
          await fs.writeFile(local, Buffer.from(await f.data()));
          paths.push(local);
        }
      }

      const unique = [...new Set(paths)];
      if (unique.length === 0) return;

      log.info(`Tree drop: ${unique.length} file(s) onto ${servers.map(s => s.name).join(', ')}`);
      await this.onDrop(servers, unique);
    } finally {
      // Single cleanup point — covers early returns AND staging errors.
      if (tmpDir) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
      }
    }
  }

  private resolveTargets(): ServerConfig[] {
    const ticked = new Set(this.selection.servers);
    return this.getConfig().servers.filter(s => ticked.has(s.name));
  }
}
