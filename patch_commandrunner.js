const fs = require('fs');
let code = fs.readFileSync('src/features/commandRunner.ts', 'utf8');
code = code.replace(/await cmdOpenTerminal\(ctx, \{ serverName: server\.name \}\);/g, "await cmdOpenTerminal(ctx, { serverName: server.name });\n      await new Promise(resolve => setTimeout(resolve, 1500));");
fs.writeFileSync('src/features/commandRunner.ts', code);
