import { Command } from 'commander';

import { CliError } from '../lib/errors.js';
import { confirmAction } from '../lib/confirm.js';
import { idempotencyKey } from '../lib/idempotency.js';
import { addWaitOptions, isRunningStatus, waitSettings, waitUntil } from '../lib/wait.js';
import { client, download, emit, emitWaited, globals, pageSize, toInt } from './shared.js';
import { apiPath } from '../lib/path.js';
import { fileForm } from '../lib/files.js';

const prices = { 'find-accounts': 5, 'enrich-accounts': 3, 'find-contacts': 2, 'enrich-contacts': 1, 'phone-tcpa-check': 2 } as const;
const toolSummaries: Record<keyof typeof prices, string> = {
  'find-accounts': 'Find target accounts from a website (reserves 5 credits per requested account; charges 5 per trigger account, 2 per baseline account)',
  'enrich-accounts': 'Research your own accounts for trigger signals, from --account options or a .csv or .xlsx file (reserves 3 credits per account; charges 3 with a signal, 1 with none, 0 if not found or not finished)',
  'find-contacts': 'Find contacts at one account, or every account in a .csv or .xlsx file (2 credits per contact)',
  'enrich-contacts': 'Fill in the details of one contact, or every contact in a .csv or .xlsx file (1 credit each, 0 when nothing is found)',
  'phone-tcpa-check': 'Check a phone number, or every number in a .csv or .xlsx file, for line type, Do Not Call lists, litigators and complainers (2 credits each)',
};
type ToolName = keyof typeof prices;
const csv = (value?: string) => value?.split(',').map(item => item.trim()).filter(Boolean) || [];
const aliases: Partial<Record<ToolName, string>> = { 'enrich-contacts': 'enrich', 'phone-tcpa-check': 'phone-check' };

/**
 * File runs (the UI's CSV upload tab): the tools that take a file, and the
 * one-record option each needs when there is no file.
 */
const fileTools: Partial<Record<ToolName, { flag: string; key: string; singleKeys: string[] }>> = {
  'enrich-accounts': { flag: '--account', key: 'account', singleKeys: ['account'] },
  'find-contacts': { flag: '--account', key: 'account', singleKeys: ['account', 'domain'] },
  'enrich-contacts': { flag: '--company', key: 'company', singleKeys: ['company', 'firstName', 'lastName', 'email', 'domain', 'linkedin'] },
  'phone-tcpa-check': { flag: '--phone', key: 'phone', singleKeys: ['phone'] },
};
const FILE_TYPES: Record<string, string> = {
  '.csv': 'text/csv',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** One record or one file, never both and never neither (exit 2, nothing sent). */
function checkInput(tool: ToolName, o: Record<string, unknown>): void {
  const spec = fileTools[tool];
  if (!spec) return;
  if (o.sheet !== undefined && o.file === undefined) {
    throw new CliError('--sheet needs --file.', 2, { code: 'invalid_input' });
  }
  if (o.file !== undefined && o.previewToken !== undefined) {
    throw new CliError('Give --file or --preview-token, not both.', 2, { code: 'invalid_input' });
  }
  if (o.file !== undefined || o.previewToken !== undefined) {
    const mixed = spec.singleKeys.filter(key => o[key] !== undefined);
    if (mixed.length) {
      throw new CliError('Give --file or the options for one record, not both.', 2, { code: 'invalid_input' });
    }
    return;
  }
  if (o[spec.key] === undefined) {
    throw new CliError(`${spec.flag} is required unless you give --file.`, 2, { code: 'invalid_input' });
  }
}

type FilePreview = {
  dry_run?: boolean;
  preview_token?: string;
  counts?: { rows: number; valid: number; invalid: number; duplicates: number };
  credits_required?: number;
  [key: string]: unknown;
};

/**
 * The server's preview of a file: the same check and quote the UI shows,
 * including what it changed and which rows it cannot run. Spends nothing.
 */
async function previewFile(command: Command, tool: ToolName, o: Record<string, unknown>, proposal: Record<string, unknown>): Promise<FilePreview> {
  const path = String(o.file);
  const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
  const fields: Record<string, string | undefined> = { sheet: o.sheet as string | undefined };
  if (tool === 'find-contacts') fields.max_contacts_per_account = String(proposal.max_contacts_per_account);
  const form = await fileForm(path, fields, FILE_TYPES[extension]);
  if (tool === 'find-contacts') for (const title of csv(o.titles as string)) form.append('titles', title);
  return await client(command).request(apiPath`/tools/${tool}/uploads/preview`, { method: 'POST', form }) as FilePreview;
}

/** What a cancel does and does not promise (AC11). */
export const CANCEL_NOTE = 'Future work is stopped. Provider work already accepted may still finish and be charged. No refund is promised.';

async function cancelRun(command: Command, id: string): Promise<void> {
  const run = await client(command).request(apiPath`/tools/runs/${id}/cancel`, { method: 'POST' }) as Record<string, unknown>;
  emit(command, { ...run, note: CANCEL_NOTE });
}

/**
 * A count the person asked for. Below 1 or not a whole number is refused, not
 * quietly raised: `--cap 0` used to become 1 and start a paid run (AVI-1140
 * E2E, 2026-10-07). Above the plan's maximum is still lowered, with a note.
 */
function askedCount(value: unknown, flag: string, fallback: number): number {
  const asked = toInt(value === undefined ? undefined : String(value), flag) ?? fallback;
  if (asked < 1) throw new CliError(`${flag} must be at least 1.`, 2, { code: 'invalid_input' });
  return asked;
}

/** Enrich Accounts' limits per run (D6): 50, 5 on a trial. */
const ENRICH_ACCOUNTS_MAX = 50;
const ENRICH_ACCOUNTS_TRIAL_MAX = 5;

const DOMAIN_SHAPE = /^(https?:\/\/)?(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i;
// "Acme, Inc." is one name: a company suffix after the comma stays with it.
const COMPANY_SUFFIX = /^((inc|llc|ltd|limited|corp|corporation|company|plc|gmbh|ag|lp|llp|pte ltd|pvt ltd)\.?|co\.)$/i;
const BULLET = /^\s*(?:[-*\u2022]|\d+[.)])\s+/;
const WRAP = /^["'`\u201c\u201d\u2018\u2019\s]+|["'`\u201c\u201d\u2018\u2019\s]+$/g;
// A dash or pipe splits only when a website follows it ("Mercury - Systems" stays one name).
const SEPARATORS = [' | ', ' \u2014 ', ' \u2013 ', ' - '];
const BRACKETED = /^(.*?)\s*\(([^()]+)\)\s*$/;
const WEBSITE_ONLY = /^(https?:\/\/|www\.)/i;
type AccountLine = { account_name: string; domain?: string; location?: string };
const clean = (part: string) => part.replace(WRAP, '');
const isWebsite = (part: string) => DOMAIN_SHAPE.test(clean(part));
const websiteName = (site: string) => site.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/:?#]/)[0].toLowerCase().split('.')[0];
function lineRow(name: string, domain: string | undefined, locationParts: string[]): AccountLine {
  const location = locationParts.map(clean).filter(Boolean).join(', ');
  return { account_name: clean(name), ...(domain ? { domain: clean(domain) } : {}), ...(location ? { location } : {}) };
}

/**
 * One account line, read as the web page reads it (Enrich Accounts fixes plan
 * 2026-12-04 S2; shared cases in backend/tests/fixtures/account_list_lines.json):
 * "Name, website, location", or the website after a tab, " | ", a spaced dash or
 * in brackets; a leading bullet or number and wrapping quotes go.
 */
export function parseAccountLine(line: string): AccountLine | null {
  const text = line.replace(BULLET, '').trim();
  if (!clean(text)) return null;
  if (text.includes('\t')) {
    const [name, ...rest] = text.split('\t');
    return rest.length && isWebsite(rest[0]) ? lineRow(name, rest[0], rest.slice(1)) : lineRow(name, undefined, rest);
  }
  for (const separator of SEPARATORS) {
    let start = text.indexOf(separator);
    while (start > 0) {
      const [first, ...location] = text.slice(start + separator.length).split(',');
      if (isWebsite(first)) return lineRow(text.slice(0, start), first, location);
      start = text.indexOf(separator, start + 1);
    }
  }
  const bracketed = BRACKETED.exec(text);
  if (bracketed && isWebsite(bracketed[2])) return lineRow(bracketed[1], bracketed[2], []);
  const parts = text.split(',').map(part => part.trim());
  let name = parts.shift() ?? '';
  while (parts.length && COMPANY_SUFFIX.test(clean(parts[0]))) name = `${name}, ${parts.shift()}`;
  if (!clean(name)) return null;
  const domain = parts.length && isWebsite(parts[0]) ? parts.shift() : undefined;
  if (!domain && !parts.length && WEBSITE_ONLY.test(clean(name)) && isWebsite(name)) return lineRow(websiteName(clean(name)), name, []);
  return lineRow(name, domain, parts);
}

/** One `--account` row (see parseAccountLine). */
export function accountRow(text: string): AccountLine {
  const row = parseAccountLine(text);
  if (!row || !row.account_name) throw new CliError(`--account "${text}" has no company name.`, 2, { code: 'invalid_input' });
  return row;
}

function quote(tool: ToolName, options: Record<string, unknown>, trial = false): Record<string, unknown> {
  if (tool === 'enrich-accounts') {
    const accounts = ((options.account as string[] | undefined) ?? []).map(accountRow);
    const max = trial ? ENRICH_ACCOUNTS_TRIAL_MAX : ENRICH_ACCOUNTS_MAX;
    if (accounts.length > max) {
      throw new CliError(`One run researches up to ${max} accounts${trial ? ' on a trial' : ''}; you gave ${accounts.length}.`, 2, { code: 'invalid_input' });
    }
    return { reserves_up_to_credits: accounts.length * prices[tool], accounts };
  }
  if (tool === 'find-accounts') {
    const asked = askedCount(options.cap, '--cap', 10);
    const cap = Math.min(asked, trial ? 5 : 40);
    return { reserves_up_to_credits: cap * prices[tool], requested_account_cap: cap, ...(cap !== asked ? { adjusted: `Account cap adjusted from ${asked} to ${cap}.` } : {}) };
  }
  if (tool === 'find-contacts') {
    const asked = askedCount(options.depth, '--depth', 15);
    const depth = Math.min(asked, trial ? 5 : 15);
    return { reserves_up_to_credits: depth * prices[tool], max_contacts_per_account: depth, ...(depth !== asked ? { adjusted: `Search depth adjusted from ${asked} to ${depth}.` } : {}) };
  }
  return { reserves_up_to_credits: prices[tool] };
}

function body(tool: ToolName, o: Record<string, unknown>, proposal: Record<string, unknown>): unknown {
  if (tool === 'enrich-accounts') {
    const shared = {
      company_website: o.website, industries: o.industry ? [o.industry] : [],
      ...(o.guidance ? { guidance: o.guidance } : {}),
      ...(o.caseStudyUrl ? { case_study_url: o.caseStudyUrl } : {}),
    };
    if (o.file !== undefined || o.previewToken !== undefined) return { input_mode: 'CSV', preview_token: proposal.preview_token, ...shared };
    return { input_mode: 'PLAYGROUND', accounts: proposal.accounts, ...shared };
  }
  if (tool === 'find-accounts') return {
    company_website: o.website, requested_account_cap: proposal.requested_account_cap,
    industries: csv(o.industries as string), company_sizes: csv(o.sizes as string), locations: csv(o.locations as string),
  };
  if (o.file !== undefined || o.previewToken !== undefined) return {
    input_mode: 'CSV', preview_token: proposal.preview_token,
    ...(tool === 'find-contacts' ? { titles: csv(o.titles as string), max_contacts_per_account: proposal.max_contacts_per_account } : {}),
  };
  if (tool === 'find-contacts') return {
    input_mode: 'PLAYGROUND', account: { account_name: o.account, domain: o.domain || undefined },
    titles: csv(o.titles as string), max_contacts_per_account: proposal.max_contacts_per_account,
  };
  if (tool === 'enrich-contacts') return { input_mode: 'PLAYGROUND', contact: {
    first_name: o.firstName, last_name: o.lastName, email: o.email, company: o.company,
    domain: o.domain, linkedin_url: o.linkedin,
  } };
  return { input_mode: 'PLAYGROUND', phone_number: o.phone };
}

function addToolOptions(command: Command, tool: ToolName): Command {
  command.option('--idempotency-key <key>', 'a retry with the same key and the same request returns the same run, not a second one; default: a new random key each run');
  if (tool === 'find-accounts') command.requiredOption('--website <url>', 'your company website, used to find matching accounts')
    .option('--cap <n>', 'most accounts to find (up to 40; 5 on a trial)', '10')
    .option('--industries <csv>', 'comma-separated industries to look in').option('--sizes <csv>', 'comma-separated company sizes').option('--locations <csv>', 'comma-separated places');
  if (tool === 'enrich-accounts') command.requiredOption('--website <url>', 'your company website; the signals to look for come from it')
    .option('--account <row>', 'one account as "Name, website, location" (website and location optional); repeat for each account, up to 50 (5 on a trial); needed unless --file', (value: string, previous?: string[]) => [...(previous ?? []), value])
    .option('--industry <name>', 'one industry to shape the signals to look for (optional)')
    .option('--guidance <text>', 'steer the pains and signals to look for, as campaign guidance (optional)')
    .option('--case-study-url <url>', 'a page with one of your customer stories, to shape the signals (optional)');
  if (tool === 'find-contacts') command.option('--account <name>', 'the company name (needed unless --file)').requiredOption('--titles <csv>', 'comma-separated job titles to look for')
    .option('--domain <domain>', 'the company web domain').option('--depth <n>', 'most contacts to find for each account (up to 15; 5 on a trial)', '15');
  if (tool === 'enrich-contacts') command.option('--company <name>', 'the company name (needed unless --file)').option('--first-name <name>', 'the contact first name').option('--last-name <name>', 'the contact last name')
    .option('--email <email>', 'the contact email').option('--domain <domain>', 'the company web domain').option('--linkedin <url>', 'the contact LinkedIn profile URL');
  if (tool === 'phone-tcpa-check') command.option('--phone <number>', 'the phone number to check (needed unless --file)');
  if (fileTools[tool]) {
    command.option('--file <path>', 'a .csv or .xlsx file of rows to run instead of one record; quote --file shows what the server will run, change and skip')
      .option('--sheet <name>', 'with an .xlsx file: the sheet to read (default: the sheet that holds your list)');
  }
  return command;
}

export function registerTools(program: Command): void {
  const tools = program.command('tools').description('Quote and run Avair data tools');
  for (const name of ['credits', 'balance']) {
    tools.command(name).description('Show your Tools credit balance').action(async function (this: Command) { emit(this, await client(this).request('/tools/credits')); });
  }
  const listRuns = async function (this: Command, o: { toolType?: string; status?: string; limit?: string; mine?: boolean }) {
    // The server matches the stored name exactly: find-accounts is FIND_ACCOUNTS (F20).
    const toolType = o.toolType?.trim().toUpperCase().replaceAll('-', '_');
    emit(this, await client(this).request('/tools/runs', { query: { tool_type: toolType, status: o.status, limit: pageSize(o.limit, '--limit', 50, 20), mine: o.mine ? true : undefined } }));
  };
  const runs = tools.command('runs').description('Tools runs: list, show, export, cancel');
  for (const group of [tools, runs]) {
    group.command('list').description('List Tools runs').option('--tool-type <type>', 'only runs of this tool').option('--status <status>', 'only runs with this status').option('--mine', 'only your own runs').option('--limit <n>', 'page size, at most 50', '20').action(listRuns);
  }
  for (const [group, name] of [[runs, 'show'], [tools, 'status']] as const) {
    group.command(`${name} <runId>`).description('Show one Tools run').action(async function (this: Command, id: string) { emit(this, await client(this).request(apiPath`/tools/runs/${id}`)); });
  }
  tools.command('results <runId>').description('Show the results of a Tools run, a page at a time')
    .option('--offset <n>', 'rows to skip', '0').option('--limit <n>', 'rows per page, at most 100', '50').option('--all', 'read every page')
    .action(async function (this: Command, id: string, o) {
      // The server gives 50 rows unless asked; without paging the rest stayed out of reach (F33).
      const limit = Math.min(toInt(o.limit, '--limit') ?? 50, 100);
      const offset = toInt(o.offset, '--offset') ?? 0;
      if (limit < 1 || offset < 0) throw new CliError('--limit must be at least 1 and --offset at least 0.', 2, { code: 'invalid_input' });
      type Page = { items?: unknown[]; next_offset?: number | null };
      const read = (from: number) => client(this).request(apiPath`/tools/runs/${id}/items`, { query: { offset: from, limit } }) as Promise<Page>;
      let page = await read(offset);
      if (o.all) {
        const items = [...(page.items ?? [])];
        let from = offset;
        while (typeof page.next_offset === 'number' && page.next_offset > from) {
          from = page.next_offset;
          page = await read(from);
          items.push(...(page.items ?? []));
        }
        page = { ...page, items, next_offset: null };
      }
      emit(this, page);
      if (!globals(this).json && typeof page?.next_offset === 'number') {
        process.stderr.write(`More results: avair tools results ${id} --offset ${page.next_offset}\n`);
      }
    });
  runs.command('export <runId>').description('Download the results of a run as a CSV file, or your uploaded file with the results in it').option('-o, --output <file>', 'where to write the file')
    .option('--layout <layout>', 'standard (the results CSV), original (your uploaded .csv or .xlsx with the results after each row) or not_found (only the rows not found and not charged)', 'standard')
    .action(async function (this: Command, id: string, o) {
      const layout = String(o.layout);
      if (!['standard', 'original', 'not_found'].includes(layout)) throw new CliError('--layout is standard, original or not_found.', 2, { code: 'invalid_input' });
      await download(this, apiPath`/tools/runs/${id}/download`, o.output, layout === 'standard' ? undefined : { layout });
    });
  for (const group of [tools, runs]) {
    group.command('cancel <runId>').description('Stop future work of a Tools run').action(async function (this: Command, id: string) { await cancelRun(this, id); });
  }

  for (const tool of Object.keys(prices) as ToolName[]) {
    const group = tools.command(tool).description(toolSummaries[tool]);
    if (aliases[tool]) group.alias(aliases[tool]!);
    addToolOptions(group.command('quote').description('Show the credit cost without starting a run'), tool).action(async function (this: Command, o) {
      quote(tool, o);  // a bad count stops here, before any request
      checkInput(tool, o);
      const identity = await client(this).request('/agent-access/whoami') as { tenant?: { is_trial?: boolean } };
      const proposal = quote(tool, o, Boolean(identity.tenant?.is_trial));
      if (o.file === undefined) { emit(this, proposal); return; }
      const preview = await previewFile(this, tool, o, proposal);
      if (preview.dry_run) { emit(this, preview); return; }
      // Everything read from the file (headers, cells, sheet names, the rows
      // and their reasons) goes under `untrusted`: a spreadsheet can come from
      // anyone. The token and the numbers stay at the top.
      const { preview_token, expires_at, counts, credits_required, estimated_completion_seconds, ...fromFile } = preview;
      const titles = tool === 'find-contacts' ? ` --titles "${String(o.titles)}" --depth ${String(proposal.max_contacts_per_account)}`
        : tool === 'enrich-accounts' ? ` --website ${String(o.website)}${o.industry ? ` --industry "${String(o.industry)}"` : ''}` : '';
      emit(this, {
        preview_token, expires_at, counts, credits_required, reserves_up_to_credits: credits_required, estimated_completion_seconds,
        start_with: `avair tools ${tool} start --preview-token ${String(preview_token)}${titles} --yes`,
        untrusted: fromFile,
      });
    });
    const start = addToolOptions(group.command('start').description('Start a run and reserve its credits (needs --yes)'), tool);
    if (fileTools[tool]) {
      start.option('--preview-token <token>', 'start the file run `quote --file` returned, exactly as quoted (valid for an hour); without it, --file checks the file again and runs that new quote');
    }
    addWaitOptions(start).action(async function (this: Command, o) {
      quote(tool, o);  // a bad count stops here, before any request
      checkInput(tool, o);
      const api = client(this);
      const identity = await api.request('/agent-access/whoami') as { tenant?: { is_trial?: boolean } };
      const proposal = quote(tool, o, Boolean(identity.tenant?.is_trial));
      if (o.previewToken !== undefined) {
        // The quote the user approved: the server holds its rows and price.
        proposal.preview_token = o.previewToken;
        proposal.reserves_up_to_credits = undefined;
      } else if (o.file !== undefined) {
        // One step: check the file again and run that new quote. Its credits
        // are what the confirmation shows.
        const preview = await previewFile(this, tool, o, proposal);
        if (preview.dry_run) {
          // Show the paid request too, with the token the preview would return.
          const run = await api.request(apiPath`/tools/${tool}/runs`, {
            method: 'POST', body: body(tool, o, { ...proposal, preview_token: '<preview_token from the preview>' }),
            headers: { 'Idempotency-Key': idempotencyKey(o.idempotencyKey), 'X-Avair-Confirm': 'yes' },
          });
          emit(this, { dry_run: true, preview, run });
          return;
        }
        if (!preview.counts?.valid || !preview.preview_token) {
          throw new CliError('The file has no rows that can run.', 2, {
            code: 'no_valid_rows', hint: `Run \`avair tools ${tool} quote --file ${String(o.file)}\` to see each row's problem.`,
          });
        }
        proposal.preview_token = preview.preview_token;
        proposal.reserves_up_to_credits = preview.credits_required;
      }
      const g = globals(this);
      const cost = proposal.reserves_up_to_credits === undefined
        ? 'the credits quoted for that file'
        : `${String(proposal.reserves_up_to_credits)} credits`;
      if (!g.yes && !g.dryRun && (!g.input || !await confirmAction(`This run may reserve ${cost}. Continue?`))) {
        throw new CliError(`This run may reserve ${cost}. Re-run with --yes to confirm.`, 4, { code: 'confirmation_required' });
      }
      const run = await client(this).request(apiPath`/tools/${tool}/runs`, {
        method: 'POST', body: body(tool, o, proposal), retryWrite: true,
        headers: { 'Idempotency-Key': idempotencyKey(o.idempotencyKey), 'X-Avair-Confirm': 'yes' },
      }) as { id?: string; status?: string };
      if (!o.wait || !run?.id) { emit(this, run); return; }
      const id = run.id;
      emitWaited(this, await waitUntil(
        () => client(this).request(apiPath`/tools/runs/${id}`) as Promise<{ status?: string }>,
        current => !isRunningStatus(current.status), waitSettings(o), { id, check: `avair tools runs show ${id}` },
      ), `avair tools runs show ${id}`);
    });
  }
}
