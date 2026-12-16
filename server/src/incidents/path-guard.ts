/** Сырой путь (до ?) содержит сегмент .. или закодированные точку, слэш, обратный слэш (%2e, %2f, %5c, без учёта регистра). */
export function isPathTraversal(rawUrl: string): boolean {
  const path = rawUrl.split('?')[0];
  return /%2e|%2f|%5c/i.test(path) || /(^|[/\\])\.\.([/\\]|$)/.test(path);
}
