const fs = require('node:fs/promises');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

// VS Code terminals can pass this flag to child processes. Launch the editor as Electron.
delete process.env.ELECTRON_RUN_AS_NODE;

async function main() {
  const launchArgs = ['--disable-extensions', '--new-window'];
  // The default checkout path on macOS runners exceeds the 103-byte IPC socket limit.
  const userData = process.platform === 'darwin' ? await fs.mkdtemp('/tmp/vsc-') : undefined;
  if (userData) launchArgs.push(`--user-data-dir=${userData}`);
  try {
    await runTests({
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH,
      extensionDevelopmentPath: path.resolve(__dirname, '../..'),
      extensionTestsPath: require.resolve('./suite'),
      launchArgs
    });
  } finally {
    if (userData) await fs.rm(userData, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
