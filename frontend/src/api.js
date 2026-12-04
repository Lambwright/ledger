// LEDGER Worker client. Every call carries the signed-in Einbau ID token
// (see auth.js / AuthGate.jsx); the worker checks it, and LEDGER access in
// HELM, on every request. Replaced the old "frontend key" 2026-09-28 — that
// key sat in this public bundle, so anyone with the URL could bill.
import { authErrorMessage, authHeader, storeToken } from './auth';

const WORKER_URL = import.meta.env.VITE_WORKER_URL;

async function post(action, payload) {
  const res = await fetch(WORKER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    body: JSON.stringify({ action, ...payload })
  });
  // The worker hands back a fresh token when the current one is getting old.
  const refreshed = res.headers.get('X-Refreshed-Token');
  if (refreshed) storeToken(refreshed);
  if (res.status === 401) {
    window.dispatchEvent(new Event('ledger:unauthorized'));
    throw new Error('Your session ended — sign in again.');
  }
  if (res.status === 429) {
    const body = await res.clone().json().catch(() => ({}));
    if (body.error === 'blocked') {
      window.dispatchEvent(new Event('ledger:blocked'));
      throw new Error(authErrorMessage('blocked'));
    }
  }
  return res;
}

async function callAction(action, payload) {
  const res = await post(action, payload);
  const body = await res.json();
  if (!res.ok) {
    // Carry code/unlinkedCount through so callers can distinguish the
    // "confirm and retry" case (UNLINKED_TIMECARDS) from a plain failure.
    const err = new Error(body.error || `Request failed with status ${res.status}`);
    err.code = body.code;
    err.unlinkedCount = body.unlinkedCount;
    err.runs = body.runs;
    throw err;
  }
  return body;
}

// A billing run whose answer never arrived (2026-11-23, 562949955461743): the
// work may have got partway in Procore, so never let it look like nothing
// happened. Its items stay blocked on the worker until someone checks.
function connectionLost() {
  const err = new Error(
    'The connection to LEDGER dropped before the run finished. It may already have created a Change Event, ' +
    'Change Order or invoice in Procore. Check Procore before trying again: if this selection is still blocked, ' +
    'LEDGER will show what that run left behind.'
  );
  err.code = 'CONNECTION_LOST';
  return err;
}

// generate_invoice / push_to_draft_co stream NDJSON — one line per progress
// event, ending in {type:'done', result} or {type:'error', ...}. Always a 200
// HTTP response; success/failure lives in that final line, not res.ok.
async function streamAction(action, payload, onProgress) {
  let res;
  try {
    res = await post(action, payload);
  } catch (e) {
    // fetch itself failed: the request may still have reached the worker.
    if (e instanceof TypeError) throw connectionLost();
    throw e;
  }

  if (!res.body) {
    // No streaming support (very old browser) — fall back to a plain read.
    const body = await res.json();
    if (body.type === 'error' || !res.ok) {
      const err = new Error(body.error || `Request failed with status ${res.status}`);
      err.code = body.code;
      err.unlinkedCount = body.unlinkedCount;
      throw err;
    }
    return body.result ?? body;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result = null;
  let errorEvt = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const evt = JSON.parse(line);
        if (evt.type === 'done') result = evt.result;
        else if (evt.type === 'error') errorEvt = evt;
        else onProgress?.(evt);
      }
    }
  } catch {
    if (!result && !errorEvt) throw connectionLost();
  }

  if (errorEvt) {
    const err = new Error(errorEvt.error || 'Request failed');
    err.code = errorEvt.code;
    err.unlinkedCount = errorEvt.unlinkedCount;
    err.ticketNumbers = errorEvt.ticketNumbers;
    err.runs = errorEvt.runs;
    throw err;
  }
  // The stream ended with neither "done" nor "error": cut off, not cancelled.
  if (result == null) throw connectionLost();
  return result;
}

export function listPendingTickets({ tenantId, projectId }) {
  return callAction('list_pending_tickets', { tenant_id: tenantId, project_id: projectId });
}

export function ticketDetail({ tenantId, projectId, entryId }) {
  return callAction('ticket_detail', {
    tenant_id: tenantId, project_id: projectId, entry_id: entryId
  });
}

export function listPrimeContracts({ projectId }) {
  return callAction('list_prime_contracts', { project_id: projectId });
}

// Only relevant to generateInvoice (pushToDraftCO never creates an invoice,
// so never touches a billing period).
export function listBillingPeriods({ projectId }) {
  return callAction('list_billing_periods', { project_id: projectId });
}

// Preview/edit step (Ben's ask 2026-09-15) — computes exactly what a real
// push would create, without touching Procore, using the SAME logic the
// real path runs. Returns { label, multi, totalAmount, unlinkedCount, lines }
// where each line is { description, hours, rate, amount, timeType }.
export function previewBilling({ tenantId, projectId, entryIds, groupBy, rateOverrides }) {
  return callAction('preview_billing', {
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds,
    group_by: groupBy, rate_overrides: rateOverrides
  });
}

// The biggest existing invoice_number across every Prime Contract on the
// project, plus 1 — Ben's ask 2026-09-14, replacing the old
// "LEDGER-T5+6-1789368228392" scheme that stood out from every other
// invoice. Shown as a suggestion the PM can type over, not a hard rule.
export async function nextInvoiceNumber({ projectId }) {
  const res = await callAction('next_invoice_number', { project_id: projectId });
  return res.next;
}

// `groupBy`: 'timecard' | 'worker_type' | 'ticket_type' | 'type' | 'total'.
// `rateOverrides`: { regular?, overtime?, double_time?, per_diem? } — a
// one-off override for this build only, not persisted to the rate table.
// `billingPeriodId`: bill against this exact period. `newBillingPeriod`:
// {startDate, endDate, dueDate?} — create one instead of picking an existing
// one. Neither given → the Worker's old fallback (the open period, or one
// dated today) — found live 2026-09-14 that a project with no open period
// silently failed AFTER the Change Event + Change Order were already
// created and approved, so this is exposed here rather than left implicit.
// `onProgress(evt)` fires for each streamed progress line.
// `billingDate`: required — the Worker throws without it. Found live
// 2026-09-14 that this was silently defaulting to the billing period's own
// end date, with no PM visibility or control over it at all.
// `editedLines`: from the preview/edit screen — an array parallel to the
// preview's `lines` (same order/length), each { description?, rate? }.
// Omitted/empty fields on a line mean "keep what preview computed."
export function generateInvoice({
  tenantId, projectId, entryIds, userId, confirmUnlinked, primeContractId, groupBy, rateOverrides,
  editedLines, billingPeriodId, newBillingPeriod, invoiceNumber, billingDate, onProgress
}) {
  return streamAction('generate_invoice', {
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, user_id: userId,
    confirm_unlinked: !!confirmUnlinked,
    group_by: groupBy,
    rate_overrides: rateOverrides,
    // Only send when the panel knows which Prime Contract it's in (Procore
    // passed it as context, or the user picked one) — omitted → the Worker
    // picks the first Approved PC, which is ambiguous on a multi-contract project.
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(editedLines ? { edited_lines: editedLines } : {}),
    ...(billingPeriodId ? { billing_period_id: billingPeriodId } : {}),
    ...(newBillingPeriod ? {
      new_billing_period: {
        start_date: newBillingPeriod.startDate, end_date: newBillingPeriod.endDate, due_date: newBillingPeriod.dueDate
      }
    } : {}),
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {}),
    billing_date: billingDate
  }, onProgress);
}

export function pushToDraftCO({ tenantId, projectId, entryIds, userId, confirmUnlinked, primeContractId, groupBy, rateOverrides, editedLines, onProgress }) {
  return streamAction('push_to_draft_co', {
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, user_id: userId,
    confirm_unlinked: !!confirmUnlinked,
    group_by: groupBy,
    rate_overrides: rateOverrides,
    ...(editedLines ? { edited_lines: editedLines } : {}),
    ...(primeContractId ? { prime_contract_id: primeContractId } : {})
  }, onProgress);
}

// Undoes a 'draft_co' push for a ticket — either because the PM deleted the
// Change Order/Event in Procore (LEDGER also self-heals this automatically on
// the next load, but not for rows written before that tracking existed) or
// just wants to redo it with different settings. Never touches an already-
// invoiced ('billed') row.
export function revertToUnbilled({ tenantId, projectId, entryId, includeBilled, includeWrittenOff, includeBudgeted, includeBilledOutside }) {
  return callAction('revert_to_unbilled', {
    tenant_id: tenantId, project_id: projectId, entry_id: entryId,
    include_billed: !!includeBilled, include_written_off: !!includeWrittenOff,
    include_budgeted: !!includeBudgeted, include_billed_outside: !!includeBilledOutside
  });
}

// Direct costs' own undo (Ben's ask 2026-09-17) — they never had one before.
export function revertDirectCost({ tenantId, projectId, directCostId, includeBilled, includeWrittenOff, includeBudgeted, includeBilledOutside }) {
  return callAction('revert_direct_cost', {
    tenant_id: tenantId, project_id: projectId, direct_cost_id: directCostId,
    include_billed: !!includeBilled, include_written_off: !!includeWrittenOff,
    include_budgeted: !!includeBudgeted, include_billed_outside: !!includeBilledOutside
  });
}

// billingMode: 'tm' | 'fixed_price' | 'non_billable' | null/'auto' to clear
// back to whatever Procore's own project_type derives.
export function setProjectBillingMode({ tenantId, projectId, billingMode, userId }) {
  return callAction('set_project_billing_mode', {
    tenant_id: tenantId, project_id: projectId, billing_mode: billingMode, user_id: userId
  });
}

// ============================================================
// Direct costs (Ben's ask 2026-09-15/16) — same list/detail/preview/commit
// shape as T&M tickets above, parallel actions rather than overloaded ones.
// ============================================================

export function listPendingDirectCosts({ tenantId, projectId }) {
  return callAction('list_pending_direct_costs', { tenant_id: tenantId, project_id: projectId });
}

// Replaces the old directCostDetail (never actually returned line items) —
// per-line DC billing (Ben's ask 2026-09-22) needs tenantId too, to look up
// each line's own billed status.
export function directCostLineDetail({ tenantId, projectId, directCostId }) {
  return callAction('direct_cost_line_detail', { tenant_id: tenantId, project_id: projectId, direct_cost_id: directCostId });
}

// `markupPercent` — omit to use the Worker's own default (20%). `groupBy`:
// 'per_dc' (default) | 'per_line_item' | 'total' — Ben's ask 2026-09-17.
// `directCostLineIds` ("<dcId>:<lineItemId>" strings) — explicit per-line
// picks (Ben's ask 2026-09-22), alongside or instead of whole-DC `directCostIds`.
export function previewDirectCostBilling({ projectId, directCostIds, directCostLineIds, markupPercent, groupBy }) {
  return callAction('preview_direct_cost_billing', {
    project_id: projectId, direct_cost_ids: directCostIds,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(groupBy ? { group_by: groupBy } : {})
  });
}

export function generateDirectCostInvoice({
  tenantId, projectId, directCostIds, directCostLineIds, userId, primeContractId, markupPercent,
  billingPeriodId, newBillingPeriod, invoiceNumber, billingDate, onProgress
}) {
  return streamAction('generate_direct_cost_invoice', {
    tenant_id: tenantId, project_id: projectId, direct_cost_ids: directCostIds, user_id: userId,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(billingPeriodId ? { billing_period_id: billingPeriodId } : {}),
    ...(newBillingPeriod ? {
      new_billing_period: {
        start_date: newBillingPeriod.startDate, end_date: newBillingPeriod.endDate, due_date: newBillingPeriod.dueDate
      }
    } : {}),
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {}),
    billing_date: billingDate
  }, onProgress);
}

export function pushDirectCostToDraftCO({ tenantId, projectId, directCostIds, directCostLineIds, userId, primeContractId, markupPercent, onProgress }) {
  return streamAction('push_direct_cost_to_draft_co', {
    tenant_id: tenantId, project_id: projectId, direct_cost_ids: directCostIds, user_id: userId,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {})
  }, onProgress);
}

// ============================================================
// Commitments / subcontractor invoices (Ben's ask 2026-09-24) — same shape
// as direct costs. `commitmentLineIds` are "<commitmentId>:<lineItemId>".
// `groupBy`: 'per_commitment' (default) | 'per_line_item' | 'total'.
// ============================================================

export function revertCommitment({ tenantId, projectId, commitmentId, includeBilled, includeWrittenOff, includeBudgeted, includeBilledOutside }) {
  return callAction('revert_commitment', {
    tenant_id: tenantId, project_id: projectId, commitment_id: commitmentId,
    include_billed: !!includeBilled, include_written_off: !!includeWrittenOff, include_budgeted: !!includeBudgeted,
    include_billed_outside: !!includeBilledOutside
  });
}

// Project Settings (2026-09-24) — per-project defaults that pre-fill the
// Configure screen. `settings` is the whole form: blank/null fields clear
// back to the company default.
export function getProjectSettings({ tenantId, projectId }) {
  return callAction('get_project_settings', { tenant_id: tenantId, project_id: projectId });
}

export function saveProjectSettings({ tenantId, projectId, userId, settings }) {
  return callAction('save_project_settings', { tenant_id: tenantId, project_id: projectId, user_id: userId, settings });
}

// Sends this project's record counts to the company portfolio page — the
// sidebar already has every list loaded, so this costs no Procore requests.
export function saveProjectCounts({ tenantId, projectId, counts }) {
  return callAction('save_portfolio_counts', { tenant_id: tenantId, project_id: projectId, counts });
}

// The project's bulk reconciliation, if a LEDGER admin did one (banner).
export function getProjectReconciliation({ projectId }) {
  return callAction('project_reconciliation', { project_id: projectId });
}

// Project search for LEDGER opened outside Procore (phone / home-screen app).
export function searchProjects({ query }) {
  return callAction('search_projects', { query });
}

export function listCommitments({ tenantId, projectId }) {
  return callAction('list_commitments', { tenant_id: tenantId, project_id: projectId });
}

export function commitmentLineDetail({ tenantId, projectId, commitmentId }) {
  return callAction('commitment_line_detail', { tenant_id: tenantId, project_id: projectId, commitment_id: commitmentId });
}

export function previewCommitmentBilling({ tenantId, projectId, commitmentIds, commitmentLineIds, markupPercent, groupBy }) {
  return callAction('preview_commitment_billing', {
    tenant_id: tenantId, project_id: projectId, commitment_ids: commitmentIds,
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(groupBy ? { group_by: groupBy } : {})
  });
}

export function generateCommitmentInvoice({
  tenantId, projectId, commitmentIds, commitmentLineIds, userId, primeContractId, markupPercent, groupBy,
  billingPeriodId, newBillingPeriod, invoiceNumber, billingDate, onProgress
}) {
  return streamAction('generate_commitment_invoice', {
    tenant_id: tenantId, project_id: projectId, commitment_ids: commitmentIds, user_id: userId,
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(groupBy ? { group_by: groupBy } : {}),
    ...(billingPeriodId ? { billing_period_id: billingPeriodId } : {}),
    ...(newBillingPeriod ? {
      new_billing_period: {
        start_date: newBillingPeriod.startDate, end_date: newBillingPeriod.endDate, due_date: newBillingPeriod.dueDate
      }
    } : {}),
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {}),
    billing_date: billingDate
  }, onProgress);
}

export function pushCommitmentToDraftCO({ tenantId, projectId, commitmentIds, commitmentLineIds, userId, primeContractId, markupPercent, groupBy, onProgress }) {
  return streamAction('push_commitment_to_draft_co', {
    tenant_id: tenantId, project_id: projectId, commitment_ids: commitmentIds, user_id: userId,
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(groupBy ? { group_by: groupBy } : {})
  }, onProgress);
}

// ============================================================
// Combined billing (Ben's ask 2026-09-16) — the action-first flow: pick
// Create Invoice / Push to CO first, then aggregate T&M tickets AND direct
// costs into one submission. Either entryIds or directCostIds may be empty
// (a selection can be all-T&M, all-direct-cost, or a genuine mix) — the
// Worker's combined functions handle all three the same way.
// ============================================================

// T&M materials: [{id, unitCost, wbsCodeId, description?}] — the ticket's quantity × a unit price, and a
// revenue code, both set in the preview (2026-11-20).
const materialLines = (materials) => (materials?.length
  ? { material_lines: materials.map(m => ({ id: m.id, unit_cost: m.unitCost, wbs_code_id: m.wbsCodeId, description: m.description })) }
  : {});
// Dispositions: [{id, amount}] — amount optional (0 when blank).
const materialMarks = (materials) => (materials?.length ? { materials: materials.map(m => ({ id: m.id, amount: m.amount || 0 })) } : {});

// Who a standalone invoice bills on a project with no approved Prime Contract:
// { customer: {id, name} | null, vendors: [{id, name}] }.
export function getBillingContext({ projectId }) {
  return callAction('billing_context', { project_id: projectId });
}

// The optional backup picker (2026-11-11): files on the direct costs / commitments being billed.
export function listBackupFiles({ projectId, directCostIds, commitmentIds }) {
  return callAction('list_backup_files', { project_id: projectId, direct_cost_ids: directCostIds, commitment_ids: commitmentIds });
}

// The side panel on an owner invoice (2026-11-11).
export function invoiceDetail({ tenantId, projectId, invoiceId }) {
  return callAction('invoice_detail', { tenant_id: tenantId, project_id: projectId, invoice_id: invoiceId });
}

// Deleting a LEDGER invoice or draft CO run: the invoice, its CO/CE (or standalone contract), and its records
// back to Unbilled (2026-11-11). Plan first (read-only), then delete.
export function listLedgerRuns({ tenantId, projectId }) {
  return callAction('list_ledger_runs', { tenant_id: tenantId, project_id: projectId });
}
export function planRunDeletion({ tenantId, projectId, invoiceId, changeOrderId }) {
  return callAction('plan_run_deletion', { tenant_id: tenantId, project_id: projectId, invoice_id: invoiceId || null, change_order_id: changeOrderId || null });
}
export function deleteLedgerRun({ tenantId, projectId, invoiceId, changeOrderId }) {
  return callAction('delete_ledger_run', { tenant_id: tenantId, project_id: projectId, invoice_id: invoiceId || null, change_order_id: changeOrderId || null });
}

// Project Directory people — for adding an installer rate in Project Settings.
export function listProjectPeople({ projectId }) {
  return callAction('list_project_people', { project_id: projectId });
}

export function listBudgetCodes({ projectId }) {
  return callAction('list_budget_codes', { project_id: projectId });
}

export function revertMaterial({ tenantId, projectId, materialId, includeBilled, includeWrittenOff, includeBudgeted, includeBilledOutside }) {
  return callAction('revert_material', {
    tenant_id: tenantId, project_id: projectId, material_id: materialId,
    include_billed: !!includeBilled, include_written_off: !!includeWrittenOff, include_budgeted: !!includeBudgeted,
    include_billed_outside: !!includeBilledOutside
  });
}

export function previewCombinedBilling({ tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, materials, groupBy, rateOverrides, markupPercent, cmMarkupPercent, dcGroupBy, cmGroupBy, title }) {
  return callAction('preview_combined_billing', {
    ...materialLines(materials),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(cmGroupBy ? { cm_group_by: cmGroupBy } : {}),
    ...(cmMarkupPercent != null && cmMarkupPercent !== '' ? { cm_markup_percent: cmMarkupPercent } : {}),
    group_by: groupBy, rate_overrides: rateOverrides,
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(dcGroupBy ? { dc_group_by: dcGroupBy } : {}),
    ...(title ? { title } : {})
  });
}

export function generateCombinedInvoice({
  tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, userId, confirmUnlinked, primeContractId, groupBy, rateOverrides,
  editedTmLines, markupPercent, cmMarkupPercent, dcGroupBy, editedDcLines, cmGroupBy, editedCmLines, title, billingPeriodId, newBillingPeriod, invoiceNumber, billingDate,
  standalone, materials, ownerVendorId, accountingMethod, contractorId, architectId, lineOrder, backupFiles, onProgress
}) {
  return streamAction('generate_combined_invoice', {
    ...(lineOrder?.length ? { line_order: lineOrder } : {}),
    ...(backupFiles?.length ? { backup_files: backupFiles } : {}),
    // No approved Prime Contract (2026-10-26): who the standalone invoice bills.
    ...(ownerVendorId ? { owner_vendor_id: ownerVendorId } : {}),
    // Standalone contract setup (2026-11-02): billing method, contractor, architect/engineer.
    ...(standalone && accountingMethod ? { accounting_method: accountingMethod } : {}),
    ...(contractorId ? { contractor_id: contractorId } : {}),
    ...(architectId ? { architect_id: architectId } : {}),
    ...materialLines(materials),
    // standalone (2026-09-26): invoice on a brand-new Prime Contract instead of a CO.
    ...(standalone ? { standalone: true } : {}),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds, user_id: userId,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(cmGroupBy ? { cm_group_by: cmGroupBy } : {}),
    ...(cmMarkupPercent != null && cmMarkupPercent !== '' ? { cm_markup_percent: cmMarkupPercent } : {}),
    ...(editedCmLines ? { edited_cm_lines: editedCmLines } : {}),
    confirm_unlinked: !!confirmUnlinked,
    group_by: groupBy, rate_overrides: rateOverrides,
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(editedTmLines ? { edited_tm_lines: editedTmLines } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(dcGroupBy ? { dc_group_by: dcGroupBy } : {}),
    ...(editedDcLines ? { edited_dc_lines: editedDcLines } : {}),
    ...(title ? { title } : {}),
    ...(billingPeriodId ? { billing_period_id: billingPeriodId } : {}),
    ...(newBillingPeriod ? {
      new_billing_period: {
        start_date: newBillingPeriod.startDate, end_date: newBillingPeriod.endDate, due_date: newBillingPeriod.dueDate
      }
    } : {}),
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {}),
    billing_date: billingDate
  }, onProgress);
}

export function pushCombinedToDraftCO({
  tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, userId, confirmUnlinked, primeContractId, groupBy, rateOverrides,
  editedTmLines, markupPercent, cmMarkupPercent, dcGroupBy, editedDcLines, cmGroupBy, editedCmLines, title, materials, lineOrder, backupFiles, onProgress
}) {
  return streamAction('push_combined_to_draft_co', {
    ...(lineOrder?.length ? { line_order: lineOrder } : {}),
    ...(backupFiles?.length ? { backup_files: backupFiles } : {}),
    ...materialLines(materials),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds, user_id: userId,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    ...(cmGroupBy ? { cm_group_by: cmGroupBy } : {}),
    ...(cmMarkupPercent != null && cmMarkupPercent !== '' ? { cm_markup_percent: cmMarkupPercent } : {}),
    ...(editedCmLines ? { edited_cm_lines: editedCmLines } : {}),
    confirm_unlinked: !!confirmUnlinked,
    group_by: groupBy, rate_overrides: rateOverrides,
    ...(primeContractId ? { prime_contract_id: primeContractId } : {}),
    ...(editedTmLines ? { edited_tm_lines: editedTmLines } : {}),
    ...(markupPercent != null && markupPercent !== '' ? { markup_percent: markupPercent } : {}),
    ...(dcGroupBy ? { dc_group_by: dcGroupBy } : {}),
    ...(editedDcLines ? { edited_dc_lines: editedDcLines } : {}),
    ...(title ? { title } : {})
  }, onProgress);
}

// Frees the items of a billing run that failed or was cut off, once someone has
// checked Procore (worker reservations.js).
export function releaseBillingRun({ tenantId, projectId, runId }) {
  return callAction('release_billing_run', { tenant_id: tenantId, project_id: projectId, run_id: runId });
}

// ============================================================
// Write-offs (Ben's ask 2026-09-17) — pure LEDGER bookkeeping, no Procore
// writes, so this is a plain action (like revert_to_unbilled), not streamed.
// ============================================================

export function writeOffRecords({ tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, materials, userId, reasonCategory, reasonNotes, invoiceNumber }) {
  return callAction('write_off_records', {
    ...materialMarks(materials),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    user_id: userId, reason_category: reasonCategory, reason_notes: reasonNotes,
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {})
  });
}

// ============================================================
// "Mark as Budgeted" (Ben's ask 2026-09-21) — a third disposition alongside
// Bill and Write Off: "already accounted for in our budgeting, don't bill
// it." Same shape as write-offs (plain action, no Procore writes), just a
// free-text note instead of a fixed reason category.
// ============================================================

// "Already Billed" (Ben's ask 2026-09-25) — billed on an invoice LEDGER didn't
// create; recorded as billed (lands in Billed), with its own simple undo.
export function markAlreadyBilled({ tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, materials, userId, invoiceNumber, notes }) {
  return callAction('mark_already_billed', {
    ...materialMarks(materials),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    user_id: userId, notes,
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {})
  });
}

// Queued reconciling (Ben, 2026-11-19): Budgeted / Written off / Already Billed
// are saved and done overnight, using no Procore calls now. action:
// 'budgeted' | 'written_off' | 'already_billed'. items: [{ kind, key, label,
// expected, amount? }] — see worker/src/queue.js. Returns { queued, total, state }.
export function queueReconcile({ tenantId, projectId, action, items, reasonCategory, reasonNotes, notes, invoiceNumber }) {
  return callAction('queue_reconcile', {
    tenant_id: tenantId, project_id: projectId, reconcile_action: action, items,
    ...(reasonCategory ? { reason_category: reasonCategory } : {}),
    ...(reasonNotes ? { reason_notes: reasonNotes } : {}),
    ...(notes ? { notes } : {}),
    ...(invoiceNumber ? { invoice_number: invoiceNumber } : {})
  });
}

// LEDGER's Procore calls this hour: { used, limit, resetAt, exhausted }. No Procore call.
export function getRateStatus() {
  return callAction('rate_status', {});
}

// What's queued for tonight on a project, plus overnight failures not yet dismissed.
export function reconcileQueueState({ tenantId, projectId }) {
  return callAction('reconcile_queue_state', { tenant_id: tenantId, project_id: projectId });
}

// Cancel a queued item, or dismiss its overnight failure.
export function cancelQueuedReconcile({ tenantId, projectId, kind, key }) {
  return callAction('cancel_queued_reconcile', { tenant_id: tenantId, project_id: projectId, kind, key });
}

export function markAsBudgeted({ tenantId, projectId, entryIds, directCostIds, directCostLineIds, commitmentIds, commitmentLineIds, materials, userId, notes }) {
  return callAction('mark_as_budgeted', {
    ...materialMarks(materials),
    tenant_id: tenantId, project_id: projectId, entry_ids: entryIds, direct_cost_ids: directCostIds,
    ...(directCostLineIds?.length ? { direct_cost_line_ids: directCostLineIds } : {}),
    ...(commitmentIds?.length ? { commitment_ids: commitmentIds } : {}),
    ...(commitmentLineIds?.length ? { commitment_line_ids: commitmentLineIds } : {}),
    user_id: userId, notes
  });
}
