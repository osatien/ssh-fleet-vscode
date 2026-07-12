const cp = require('child_process');

try {
  console.log("tmux path", cp.execSync('which tmux').toString());
} catch(e) {
  console.log("no tmux");
}
