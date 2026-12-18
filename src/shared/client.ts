import type { Request, Response, ResponseMap } from './types';

/**
 * Typed message client for popup and options pages.
 * Resolves with the result, or throws an Error carrying the worker's message.
 */
export async function send<T extends Request['type']>(
  request: Extract<Request, { type: T }>,
): Promise<ResponseMap[T]> {
  let response: Response<ResponseMap[T]> | undefined;
  try {
    response = (await chrome.runtime.sendMessage(request)) as Response<ResponseMap[T]> | undefined;
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err));
  }
  if (!response) throw new Error('The extension did not answer. Try reloading it.');
  if (!response.ok) throw new Error(response.error);
  return response.data;
}
