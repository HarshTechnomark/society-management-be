import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel } from '../communication/communication.constants';
import type { VariablesSchema } from '../communication/communication.types';
import { NOTIFY } from './gate-console.constants';

/**
 * Spec 27 section 10: the two module 27 templates, registered with module 16 (module key `27`, category VISITORS, STANDARD, admin audience:
 * holders of `security.guards.edit`). Texts in English, Hindi, Marathi and Gujarati (module 26 pattern). They replace the metadata-only rows
 * of `communication.registry.future.ts`. Data carries the device name, counts and error codes only (never names, mobiles or pass codes).
 */
const str = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const num = (required = false) => ({ type: 'number' as const, required });

type T = [title: string, body: string];
interface Texts {
  en: T;
  hi: T;
  mr: T;
  gu: T;
}

function def(
  key: string,
  channels: Channel[],
  vars: VariablesSchema,
  sample: Record<string, unknown>,
  deepLink: string,
  t: Texts,
): TemplateDefinition {
  const push = channels.includes('PUSH');
  const texts = ([title, body]: T) => ({
    inAppTitle: title,
    inAppBody: body,
    ...(push ? { pushTitle: title, pushBody: body } : {}),
  });
  return {
    key,
    scope: 'SOCIETY',
    category: 'VISITORS',
    deliveryClass: 'STANDARD',
    defaultChannels: channels,
    allowedChannels: [...new Set<Channel>(['IN_APP', ...channels])],
    variables: vars,
    sample,
    countsTowardLimit: true,
    sendWhenClosed: false,
    deepLink,
    audience: 'ADMIN',
    text: { 'en-IN': texts(t.en), 'hi-IN': texts(t.hi), 'mr-IN': texts(t.mr), 'gu-IN': texts(t.gu) },
  };
}

export const GATE_CONSOLE_TEMPLATES: TemplateDefinition[] = [
  def(
    NOTIFY.syncRejected,
    ['IN_APP', 'PUSH'],
    { batchId: num(true), deviceName: str(60, true), rejectedCount: num(true), codes: str(120) },
    { batchId: 318, deviceName: 'Main Gate tablet', rejectedCount: 2, codes: 'PASS_EXPIRED, UNIT_NOT_FOUND' },
    '/security?tab=sync&batchId={{batchId}}',
    {
      en: [
        'Offline entries not saved',
        '{{rejectedCount}} entries from {{deviceName}} were not saved ({{codes}}).',
      ],
      hi: [
        'ऑफ़लाइन एंट्री सेव नहीं हुई',
        '{{deviceName}} की {{rejectedCount}} एंट्री सेव नहीं हुई ({{codes}})।',
      ],
      mr: [
        'ऑफलाइन नोंदी जतन झाल्या नाहीत',
        '{{deviceName}} वरील {{rejectedCount}} नोंदी जतन झाल्या नाहीत ({{codes}}).',
      ],
      gu: [
        'ઑફલાઇન એન્ટ્રી સેવ થઈ નથી',
        '{{deviceName}} ની {{rejectedCount}} એન્ટ્રી સેવ થઈ નથી ({{codes}}).',
      ],
    },
  ),
  def(
    NOTIFY.deviceClockWrong,
    ['IN_APP'],
    { deviceId: num(true), deviceName: str(60, true), offsetMinutes: num(true) },
    { deviceId: 14, deviceName: 'Main Gate tablet', offsetMinutes: 40 },
    '/security?tab=devices',
    {
      en: [
        'Gate tablet clock is wrong',
        'The clock of {{deviceName}} is wrong by {{offsetMinutes}} minutes. Turn on automatic date and time.',
      ],
      hi: [
        'गेट टैबलेट की घड़ी गलत है',
        '{{deviceName}} की घड़ी {{offsetMinutes}} मिनट गलत है। ऑटोमैटिक तारीख और समय चालू करें।',
      ],
      mr: [
        'गेट टॅबलेटचे घड्याळ चुकीचे आहे',
        '{{deviceName}} चे घड्याळ {{offsetMinutes}} मिनिटांनी चुकीचे आहे. स्वयंचलित तारीख आणि वेळ चालू करा.',
      ],
      gu: [
        'ગેટ ટેબ્લેટની ઘડિયાળ ખોટી છે',
        '{{deviceName}} ની ઘડિયાળ {{offsetMinutes}} મિનિટ ખોટી છે. ઓટોમેટિક તારીખ અને સમય ચાલુ કરો.',
      ],
    },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process (called by `registerGateConsole()`). */
export function registerGateConsoleTemplates(): void {
  if (registered) return;
  registerTemplates('27', GATE_CONSOLE_TEMPLATES);
  registered = true;
}
