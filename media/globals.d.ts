declare const DOMPurify: typeof import('dompurify');
declare function acquireVsCodeApi(): {
  getState(): Partial<import('../lib/types').DashboardState> | undefined;
  setState(state: Partial<import('../lib/types').DashboardState>): void;
  postMessage(message: import('../lib/types').DashboardCommand): void;
};
