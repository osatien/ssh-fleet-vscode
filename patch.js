const fs = require('fs');
let code = fs.readFileSync('src/features/commandRunner.ts', 'utf8');
code = code.replace(/cp\.execSync\(`tmux send-keys -t \$\{sessionName\} "\$\{command\.replace\(\/"\/g, '\\\\""\)\}" C-m`\);/g, "cp.execFileSync('tmux', ['send-keys', '-t', sessionName, command, 'C-m']);");
// if the above regex fails, just replace the exact line
code = code.split('\n').map(l => {
  if (l.includes('cp.execSync') && l.includes('tmux send-keys')) {
    return "      cp.execFileSync('tmux', ['send-keys', '-t', sessionName, command, 'C-m']);";
  }
  return l;
}).join('\n');
fs.writeFileSync('src/features/commandRunner.ts', code);
