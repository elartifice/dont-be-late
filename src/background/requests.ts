import type { Request, Settings } from '../shared/types';

type Fields = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(fields: Fields, name: string): string {
  const value = fields[name];
  if (typeof value !== 'string' || value === '') throw new Error(`Invalid request: "${name}" is missing.`);
  return value;
}

/**
 * Checks a message from a UI page before anything acts on it. Messages cross a
 * process boundary as plain JSON, so their TypeScript type proves nothing here.
 */
export function parseRequest(message: unknown): Request {
  if (!isRecord(message)) throw new Error('Invalid request.');
  switch (message.type) {
    case 'getState':
    case 'addAccount':
    case 'syncNow':
    case 'testMeeting':
    case 'getLog':
      return { type: message.type };
    case 'reconnectAccount':
    case 'removeAccount':
      return { type: message.type, accountId: text(message, 'accountId') };
    case 'setCalendarEnabled':
      if (typeof message.enabled !== 'boolean') throw new Error('Invalid request: "enabled" is missing.');
      return {
        type: message.type,
        accountId: text(message, 'accountId'),
        calendarId: text(message, 'calendarId'),
        enabled: message.enabled,
      };
    case 'updateSettings':
      // Only the shape is known here; updateSettings checks every key and value.
      return { type: message.type, patch: isRecord(message.patch) ? (message.patch as Partial<Settings>) : {} };
    case 'setPause':
      if (typeof message.until !== 'number') throw new Error('Invalid request: "until" is missing.');
      return { type: message.type, until: message.until };
    case 'setOverride': {
      const { override } = message;
      if (override !== null && override !== 'skip' && override !== 'force') {
        throw new Error('Invalid request: unknown override.');
      }
      return { type: message.type, eventKey: text(message, 'eventKey'), override };
    }
    case 'openNow':
      return { type: message.type, eventKey: text(message, 'eventKey') };
    default:
      throw new Error('Unknown request.');
  }
}
