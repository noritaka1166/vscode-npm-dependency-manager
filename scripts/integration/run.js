const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

// VS Code terminals can pass this flag to child processes. Launch the editor as Electron.
delete process.env.ELECTRON_RUN_AS_NODE;

runTests({
  vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
  extensionDevelopmentPath: path.resolve(__dirname, '../..'),
  extensionTestsPath: require.resolve('./suite'),
  launchArgs: ['--disable-extensions', '--new-window']
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
