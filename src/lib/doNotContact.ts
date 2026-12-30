// A contact upload asks about the people who are on a Do Not Contact list, by
// person or by company (409 needs_confirmation, POST /upload-contacts).

/** The Review Contacts reasons (frontend lib/doNotContact.ts), in CLI words. */
export const DNC_REASONS: Record<string, string> = {
  COMPANY_LIST: 'company on your Do Not Contact list',
  USER_LIST: 'on your Do Not Contact list',
  LEFT_COMPANY: 'left the company (reported by an email reply)',
  TENANT_OPT_OUT: 'marked Do Not Contact on an earlier campaign',
  TENANT_UNSUBSCRIBED: 'unsubscribed from your emails',
  GLOBAL_SUPPRESSION: 'suppressed after a privacy request (contact support)',
};

type Match = { email: string; name?: string | null; company?: string | null; reason: string; matched_account?: string | null };

export type DncQuestion = {
  total: number;
  company_count: number;
  person_count: number;
  add_if_left_out: number;
  add_if_kept: number;
  matches: Match[];
};

/** The question of a 409; undefined for any other shape. */
export function dncQuestion(value: unknown): DncQuestion | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const count = (key: string) => (typeof raw[key] === 'number' ? raw[key] as number : 0);
  return {
    total: count('total'), company_count: count('company_count'), person_count: count('person_count'),
    add_if_left_out: count('add_if_left_out'), add_if_kept: count('add_if_kept'),
    matches: Array.isArray(raw.matches) ? raw.matches as Match[] : [],
  };
}

/** For JSON output: the names and addresses come from the file, so they are outside text. */
export const dncQuestionJson = ({ matches, ...counts }: DncQuestion) => ({ ...counts, untrusted: { matches } });

const plural = (count: number) => `${count} ${count === 1 ? 'contact' : 'contacts'}`;

/** The list that is printed before the question. */
export function dncQuestionText(question: DncQuestion): string {
  const { matches, total, company_count: companies, person_count: people } = question;
  const who = (row: Match) => [row.name, row.email, row.company].filter(Boolean).join(', ');
  const group = (title: string, count: number, rows: Match[], line: (row: Match) => string) => (count
    ? ['', `${title} (${count}):`, ...rows.map(row => `  ${line(row)}`), ...(count > rows.length ? [`  and ${count - rows.length} more`] : [])]
    : []);
  return [
    `${companies + people} of ${plural(total)} match your Do Not Contact lists.`,
    ...group('Their company is on your list for accounts', companies, matches.filter(row => row.reason === 'COMPANY_LIST'),
      row => `${who(row)}: matches ${row.matched_account ?? 'an account'} on your list`),
    ...group('On your list for contacts, always left out', people, matches.filter(row => row.reason !== 'COMPANY_LIST'),
      row => `${who(row)}: ${DNC_REASONS[row.reason] ?? 'on a Do Not Contact list'}`),
    '',
  ].join('\n');
}
