import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let hasTmux = false;
try {
  cp.execFileSync('tmux', ['-V'], { stdio: 'ignore' });
  hasTmux = true;
} catch (e) {
  console.warn('tmux is not installed in this environment. Skipping tmux tests.');
}

describe.runIf(hasTmux)('tmux command runner mechanics', () => {
  const sessionName = 'ssh-fleet-test-session';
  const tmpFile = path.join(os.tmpdir(), 'ssh-fleet-tmux-test.log');

  beforeAll(() => {

    try { cp.execFileSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' }); } catch(e){}
    try { cp.execFileSync('tmux', ['new-session', '-d', '-s', sessionName]); } catch(e){}
  });

  afterAll(() => {
    try { cp.execFileSync('tmux', ['kill-session', '-t', sessionName], { stdio: 'ignore' }); } catch(e){}
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  });

  it('should capture command output and the exit-code marker through pipe-pane', async () => {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    
    const markerHex = '1234abcd';
    const marker = `__SSH_FLEET_DONE__${markerHex}__`;
    const wrappedCommand = `echo "Hola mundo"; echo "__SSH_FLEET"'_DONE__${markerHex}__'$?`;

    cp.execFileSync('tmux', ['pipe-pane', '-t', sessionName, `cat > ${tmpFile}`]);

    // Give tmux a moment to setup the pipe
    await new Promise(r => setTimeout(r, 500));

    cp.execFileSync('tmux', ['send-keys', '-t', sessionName, wrappedCommand, 'C-m']);

    // Wait for the command to execute
    await new Promise(r => setTimeout(r, 2000));

    expect(fs.existsSync(tmpFile)).toBe(true);

    const raw = fs.readFileSync(tmpFile, 'utf8');
    const lines = raw.split(/\r?\n/);
    
    expect(lines.length).toBeGreaterThan(0);
    // The echoed command includes the wrappedCommand
    expect(raw).toContain(markerHex);
    // The output should contain the command's stdout
    expect(raw).toContain('Hola mundo');
    // The output should contain the final marker with exit code 0
    expect(raw).toContain(marker + '0');
  }, 5000);
});
