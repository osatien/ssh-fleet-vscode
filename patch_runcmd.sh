sed -i.bak "s/await broadcastCommand({/await broadcastCommand({\n    ctx,/g" src/commands/runCommand.ts
sed -i.bak "s/await runTaskOnServers({/await runTaskOnServers({\n    ctx,/g" src/commands/runCommand.ts
