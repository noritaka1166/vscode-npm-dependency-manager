let localization: typeof import('vscode').l10n;

function configureL10n(api: typeof localization) {
  localization = api;
}

function t(message: string, ...args: (string | number | boolean)[]): string {
  if (localization) return localization.t(message, ...args);
  return message.replace(/\{(\d+)\}/g, (_, index) => String(args[index]));
}

export { configureL10n, t };
