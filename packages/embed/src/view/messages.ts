import type { ViewerErrorCode } from '../client';

/** Every text the embed shows. Pass `messages` to replace any of them. Numbers arrive already formatted. */
export interface Messages {
  activity: string;
  recordHistory(name: string): string;
  actorActivity(name: string): string;
  operation: string;
  event: string;
  back: string;
  refresh: string;
  loading: string;
  loadMore: string;
  showMore: string;
  showLess: string;
  showAllChanges(count: string): string;
  moreChanges(count: string, form: Intl.LDMLPluralRule): string;
  showFullValue: string;
  showCause: string;
  showRelated: string;
  tryAgain: string;
  period: string;
  lastHours(count: string): string;
  lastDays(count: string, form: Intl.LDMLPluralRule): string;
  allAvailable: string;
  category: string;
  result: string;
  any: string;
  outcomes: Record<string, string>;
  /** `form` is the plural form of the count in the chosen language. */
  count(formatted: string, form: Intl.LDMLPluralRule): string;
  shown(shown: string, total: string, exact: boolean): string;
  noEvents: string;
  noMatches: string;
  earlierUnavailable(days: string, form: Intl.LDMLPluralRule): string;
  timeZone(zone: string): string;
  who: string;
  email: string;
  impersonatedBy: string;
  runBy: string;
  time: string;
  action: string;
  description: string;
  records: string;
  changes: string;
  ip: string;
  browser: string;
  before: string;
  after: string;
  setTo: string;
  removed: string;
  notRecorded: string;
  hidden: string;
  hiddenName(code: string): string;
  notSet: string;
  nullValue: string;
  emptyText: string;
  emptyOrNotSet: string;
  typeUnknown: string;
  changesCut(shown: string, sent: string): string;
  recordsCut(shown: string, sent: string): string;
  receivedTime: string;
  causedBy: string;
  eventUnavailable: string;
  errors: Record<ViewerErrorCode, string>;
}

const enUnavailable = 'The history could not be loaded.';
export const en: Messages = {
  activity: 'Activity',
  recordHistory: (name) => `History of ${name}`,
  actorActivity: (name) => `Activity by ${name}`,
  operation: 'Related events',
  event: 'Event',
  back: 'Back',
  refresh: 'Refresh',
  loading: 'Loading',
  loadMore: 'Load more',
  showMore: 'Show more',
  showLess: 'Show less',
  showAllChanges: (count) => `Show all ${count} changes`,
  moreChanges: (count, form) => `${count} more ${form === 'one' ? 'change' : 'changes'}`,
  showFullValue: 'Show full value',
  showCause: 'Show cause',
  showRelated: 'Show related events',
  tryAgain: 'Try again',
  period: 'Period',
  lastHours: (count) => `Last ${count} hours`,
  lastDays: (count) => `Last ${count} days`,
  allAvailable: 'All available',
  category: 'Category',
  result: 'Result',
  any: 'Any',
  outcomes: { success: 'Succeeded', failure: 'Failed', denied: 'Denied', partial: 'Partly completed', unknown: 'Unknown' },
  count: (formatted, form) => `${formatted} ${form === 'one' ? 'event' : 'events'}`,
  shown: (shown, total, exact) => `Showing ${shown} of ${exact ? '' : 'at least '}${total} events`,
  noEvents: 'No events are available.',
  noMatches: 'No events match these filters.',
  earlierUnavailable: (days, form) => `Earlier events are not available. Events are kept for ${days} ${form === 'one' ? 'day' : 'days'}.`,
  timeZone: (zone) => `Times are in ${zone}.`,
  who: 'Who',
  email: 'Email',
  impersonatedBy: 'Impersonated by',
  runBy: 'Run by',
  time: 'Time',
  action: 'Action',
  description: 'Description',
  records: 'Records',
  changes: 'Changes',
  ip: 'IP address',
  browser: 'Browser',
  before: 'Before',
  after: 'After',
  setTo: 'Set to',
  removed: 'Removed',
  notRecorded: 'Not recorded',
  hidden: 'Hidden',
  hiddenName: (code) => `Hidden name ${code}`,
  notSet: 'Not set',
  nullValue: 'Null',
  emptyText: 'Empty text',
  emptyOrNotSet: 'Empty or not set',
  typeUnknown: 'The type of this value was not recorded.',
  changesCut: (shown, sent) => `This event had ${sent} changes. Only ${shown} can be shown.`,
  recordsCut: (shown, sent) => `This event had ${sent} records. Only ${shown} can be shown.`,
  receivedTime: 'The original time could not be used. This is when the event was received.',
  causedBy: 'Caused by',
  eventUnavailable: 'This event is not available. It may no longer be stored, or you may not have access to it.',
  errors: {
    token_unavailable: enUnavailable,
    token_invalid: enUnavailable,
    scope_changed: 'Your access has changed. Reload the page.',
    unauthorized: 'You no longer have access to this history. Sign in again.',
    forbidden: 'You do not have access to this history.',
    rate_limited: 'There were too many requests. Wait a minute and try again.',
    query_invalid: 'This history cannot be shown with these settings.',
    response_invalid: enUnavailable,
    unavailable: enUnavailable,
  },
};

const arUnavailable = 'تعذّر تحميل السجل.';
const arEvents: Partial<Record<Intl.LDMLPluralRule, (count: string) => string>> = {
  zero: () => 'لا أحداث',
  one: () => 'حدث واحد',
  two: () => 'حدثان',
  few: (count) => `${count} أحداث`,
  many: (count) => `${count} حدثًا`,
};
const arDays: Partial<Record<Intl.LDMLPluralRule, (count: string) => string>> = {
  one: () => 'يوم واحد',
  two: () => 'يومين',
  few: (count) => `${count} أيام`,
  many: (count) => `${count} يومًا`,
};
export const ar: Messages = {
  activity: 'النشاط',
  recordHistory: (name) => `سجل ${name}`,
  actorActivity: (name) => `نشاط ${name}`,
  operation: 'الأحداث المرتبطة',
  event: 'الحدث',
  back: 'رجوع',
  refresh: 'تحديث',
  loading: 'جارٍ التحميل',
  loadMore: 'تحميل المزيد',
  showMore: 'عرض المزيد',
  showLess: 'عرض أقل',
  showAllChanges: (count) => `عرض كل التغييرات (${count})`,
  moreChanges: (count) => `عدد التغييرات الأخرى ${count}`,
  showFullValue: 'عرض القيمة كاملة',
  showCause: 'عرض السبب',
  showRelated: 'عرض الأحداث المرتبطة',
  tryAgain: 'إعادة المحاولة',
  period: 'الفترة',
  lastHours: (count) => `آخر ${count} ساعة`,
  lastDays: (count, form) => `آخر ${arDays[form]?.(count) ?? `${count} يوم`}`,
  allAvailable: 'كل المتاح',
  category: 'الفئة',
  result: 'النتيجة',
  any: 'الكل',
  outcomes: { success: 'نجح', failure: 'فشل', denied: 'مرفوض', partial: 'اكتمل جزئيًا', unknown: 'غير معروف' },
  count: (formatted, form) => arEvents[form]?.(formatted) ?? `${formatted} حدث`,
  shown: (shown, total, exact) => `المعروض ${shown} من ${total}${exact ? '' : ' على الأقل'}`,
  noEvents: 'لا توجد أحداث متاحة.',
  noMatches: 'لا توجد أحداث تطابق عوامل التصفية.',
  earlierUnavailable: (days, form) => `الأحداث الأقدم غير متاحة. مدة الاحتفاظ بالأحداث ${arDays[form]?.(days) ?? `${days} يوم`}.`,
  timeZone: (zone) => `الأوقات بتوقيت ${zone}.`,
  who: 'المنفّذ',
  email: 'البريد الإلكتروني',
  impersonatedBy: 'دخل نيابةً عنه',
  runBy: 'نُفّذ عبر',
  time: 'الوقت',
  action: 'الإجراء',
  description: 'الوصف',
  records: 'العناصر',
  changes: 'التغييرات',
  ip: 'عنوان IP',
  browser: 'المتصفح',
  before: 'قبل',
  after: 'بعد',
  setTo: 'القيمة الجديدة',
  removed: 'القيمة المحذوفة',
  notRecorded: 'غير مسجّل',
  hidden: 'مخفي',
  hiddenName: (code) => `اسم مخفي ${code}`,
  notSet: 'غير محدد',
  nullValue: 'قيمة فارغة (null)',
  emptyText: 'نص فارغ',
  emptyOrNotSet: 'فارغ أو غير محدد',
  typeUnknown: 'لم يُسجَّل نوع هذه القيمة.',
  changesCut: (shown, sent) => `عدد تغييرات هذا الحدث ${sent}. يمكن عرض ${shown} منها فقط.`,
  recordsCut: (shown, sent) => `عدد عناصر هذا الحدث ${sent}. يمكن عرض ${shown} منها فقط.`,
  receivedTime: 'تعذّر استخدام الوقت الأصلي. هذا وقت استلام الحدث.',
  causedBy: 'السبب:',
  eventUnavailable: 'هذا الحدث غير متاح. ربما لم يعد محفوظًا أو ليست لديك صلاحية الوصول إليه.',
  errors: {
    token_unavailable: arUnavailable,
    token_invalid: arUnavailable,
    scope_changed: 'تغيّرت صلاحية وصولك. أعد تحميل الصفحة.',
    unauthorized: 'لم تعد لديك صلاحية الوصول إلى هذا السجل. سجّل الدخول مرة أخرى.',
    forbidden: 'ليست لديك صلاحية الوصول إلى هذا السجل.',
    rate_limited: 'عدد الطلبات كبير. انتظر دقيقة ثم أعد المحاولة.',
    query_invalid: 'لا يمكن عرض هذا السجل بهذه الإعدادات.',
    response_invalid: arUnavailable,
    unavailable: arUnavailable,
  },
};
