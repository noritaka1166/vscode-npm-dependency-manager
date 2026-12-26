let localization;

function configureL10n(api) {
  localization = api;
}

function t(message, ...args) {
  if (localization) return localization.t(message, ...args);
  return message.replace(/\{(\d+)\}/g, (_, index) => args[index]);
}

module.exports = { configureL10n, t };
