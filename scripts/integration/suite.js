const assert = require('node:assert/strict');
const vscode = require('vscode');

exports.run = async () => {
  const extension = vscode.extensions.getExtension('noritaka1166.npm-dependency-manager');
  assert.ok(extension);
  await vscode.commands.executeCommand('workspaceNpmSidebar.show');
  assert.ok(extension.isActive);
  const commands = await vscode.commands.getCommands();
  for (const { command } of extension.packageJSON.contributes.commands) {
    assert.ok(commands.includes(command), command);
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    if (
      tabs.some(
        (tab) => tab.input instanceof vscode.TabInputWebview && tab.label === 'npm Packages'
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('Dashboard tab did not open');
};
