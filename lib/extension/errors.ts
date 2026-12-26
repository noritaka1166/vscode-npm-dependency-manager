export function getErrorMessage(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && error.message
    ? String(error.message)
    : String(error);
}

export function reportOptionalFailure(context: string, error: unknown) {
  console.warn(`[npm-dependency-manager] ${context}: ${getErrorMessage(error)}`);
}
