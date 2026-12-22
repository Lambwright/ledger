// LEDGER Worker — router.
//
// Two kinds of requests:
//   1. { target: "procore" | "db", ... } — generic passthrough, used for
//      manual testing/debugging against real Procore/Neon data directly.
//   2. { action: "...", ... } — LEDGER's actual business logic (app.js).
//      This is what the real frontend calls.
//
// Required secrets (set via `wrangler secret put <NAME>` — never committed):
//   PROCORE_CLIENT_ID       — LEDGER's own Procore Developer app client id
//   PROCORE_CLIENT_SECRET   — matching client secret
//   PROCORE_COMPANY_ID      — Einbau's Procore company id
//   NEON_DATABASE_URL       — Neon connection string (postgres://user:pass@host/db)
//   LEDGER_SERVICE_KEY      — shared secret our own apps send back to us,
//                             so this isn't an open proxy for anyone who finds the URL.
//   LEDGER_ALERTS_KEY       — Power Automate's key for /alerts/wrong-sub-job only.
//
// The Procore sidebar authenticates with an Einbau ID token instead
// (Authorization: Bearer — LEDGER must be ticked in HELM). Since 2026-09-28;
// before that it used a "frontend key" baked into its public JS, which let
// anyone with the sidebar's URL bill.

import { procoreRequest, flushRateCount, rateStatus } from './procore.js';
import { releaseBillingRun } from './reservations.js';
import { dbQuery } from './db.js';
import {
  listPendingTickets, ticketDetail, generateInvoice, pushToDraftCO, previewBilling,
  setProjectBillingMode, getProjectSettings, saveProjectSettings, setProjectRates, listPrimeContracts, listBillingPeriods, nextInvoiceNumber, revertToUnbilled, revertDirectCost,
  listPendingDirectCosts, directCostLineDetail, previewDirectCostBilling, generateDirectCostInvoice, pushDirectCostToDraftCO,
  previewCombinedBilling, generateCombinedInvoice, generateStandaloneInvoice, pushCombinedToDraftCO, writeOffRecords, markAsBudgeted, markAsAlreadyBilled,
  invoiceExistingChangeOrder,
  listCommitments, commitmentLineDetail, previewCommitmentBilling, generateCommitmentInvoice, pushCommitmentToDraftCO,
  revertCommitment,
  revertMaterial, listBudgetCodes, billingContext, listProjectPeople
} from './app.js';
import {
  handleProcoreWebhook, refreshIfStale, refreshProjectSnapshot, refreshProjectCounts, saveProjectCounts, projectSourceRecords,
  runScheduled, verifyEinbauUser, verifyEinbauSession, hasLedgerApp, listPortfolio, searchProjects, markUserActive, keepUserActive
} from './portfolio.js';
import { queueBulkReconciliation, reopenProject, projectReconciliation } from './bulk.js';
import { queueDeactivation, cancelDeactivation, reactivateProject } from './deactivate.js';
import { queueReconcile, queueState, cancelQueued, queuedConflicts, reconcileDigest, markDigestReviewed } from './queue.js';
import { can, READ_ACTIONS, UNDO_ACTIONS, NO_ACCESS_MESSAGE } from './roles.js';
import { getPrefs, savePref } from './prefs.js';
import { pushFinancialsToCrm, handleCrmRefresh } from './crm.js';
import { handleSubJobAlerts } from './subjob_alerts.js';
import { listSharedViews, saveSharedView, deleteSharedView } from './views.js';
import { watchRefusals, einbauAppHeader, clientHeaders } from './security.js';
import { monthFigures } from './hours.js';
import { portfolioHistory } from './history.js';
import { noteCounts, listNotes, addNote } from './notes.js';
import { invoicePanelDetail } from './invoicepanel.js';
import { listBackupFiles } from './ticketbackup.js';
import { listLedgerRuns, planRunDeletion, deleteRun } from './invoicedelete.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Ledger-Service-Key, Authorization',
  'Access-Control-Expose-Headers': 'X-Refreshed-Token',
};

// Sidebar sign-in. The sidebar lives on ledger-sidebar.pages.dev, which
// auth-worker's CORS doesn't allow, so its login/verify go through here (over
// the AUTH_WORKER service binding). The client's IP is passed on so
// auth-worker's per-IP login rate limit still sees the real caller.
async function proxyAuth(request, env, path) {
  const body = await request.text();
  const headers = { 'Content-Type': 'application/json', ...einbauAppHeader, ...clientHeaders(request) };
  const auth = request.headers.get('Authorization');
  if (auth) headers.Authorization = auth;
  const res = await env.AUTH_WORKER.fetch(`https://auth.ben-a90.workers.dev${path}`, { method: 'POST', headers, body });
  const data = await res.json().catch(() => ({}));
  // A correct Einbau ID without LEDGER ticked in HELM doesn't get a session here.
  if (res.ok && data.user && !hasLedgerApp(data.user)) {
    return json({ valid: false, error: 'no_ledger_access', message: NO_ACCESS_MESSAGE }, 403);
  }
  return json(data, res.status);
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
}

// One NDJSON line per progress event, terminated by a {type:'done'} or
// {type:'error'} line — lets generate_invoice/push_to_draft_co stream "CE
// created — id X", "CO created — id Y", per-line-item progress, etc. back to
// the panel as they happen, instead of one silent wait for the whole batch.
// Always resolves to a 200 response; success/failure lives in the final NDJSON
// line, not the HTTP status (the frontend's stream reader checks that line,
// not res.ok — see api.js streamAction).
//
// Because of that, a failure never shows up as an error status, so it's logged here too, with the step it
// was on. Before 2026-11-10 `wrangler tail` showed nothing but clean 200s for a failed run.
function ndjsonResponse(body = {}) {
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  let lastStep = null;
  async function send(obj) {
    if (obj.type === 'progress' && obj.message) lastStep = obj.message;
    if (obj.type === 'error') {
      console.error(`[billing] ${body.action || 'unknown'} failed on project ${body.project_id ?? '?'}: ${obj.error}`
        + (obj.code ? ` (code ${obj.code})` : '') + (lastStep ? ` | last step: ${lastStep}` : ''));
    }
    try {
      await writer.write(encoder.encode(JSON.stringify(obj) + '\n'));
    } catch {
      // client went away mid-stream — nothing to do
    }
  }
  return {
    response: new Response(readable, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', ...CORS_HEADERS }
    }),
    send,
    close: () => writer.close().catch(() => {})
  };
}

async function handleStreamingBillingAction(env, body) {
  const {
    action, tenant_id, project_id, entry_id, entry_ids, user_id,
    prime_contract_id, confirm_unlinked, group_by, rate_overrides, edited_lines,
    billing_period_id, new_billing_period, invoice_number, billing_date
  } = body;
  const haveEntries = entry_id || (Array.isArray(entry_ids) && entry_ids.length > 0);
  const { response, send, close } = ndjsonResponse(body);

  (async () => {
    try {
      if (!tenant_id || !project_id || !haveEntries) {
        throw new Error('tenant_id, project_id, and entry_id (or entry_ids) are required');
      }
      const fn = action === 'generate_invoice' ? generateInvoice : pushToDraftCO;
      const result = await fn(env, {
        tenantId: tenant_id, projectId: project_id,
        entryId: entry_id, entryIds: entry_ids,
        userId: user_id, primeContractId: prime_contract_id, confirmUnlinked: !!confirm_unlinked,
        groupBy: group_by, rateOverrides: rate_overrides, editedLines: edited_lines,
        billingPeriodId: billing_period_id,
        newBillingPeriod: new_billing_period && {
          startDate: new_billing_period.start_date,
          endDate: new_billing_period.end_date,
          dueDate: new_billing_period.due_date
        },
        invoiceNumber: invoice_number,
        billingDate: billing_date,
        onProgress: (evt) => send({ type: 'progress', ...evt })
      });
      await send({ type: 'done', result });
    } catch (e) {
      await send({ type: 'error', error: e.message, code: e.code, unlinkedCount: e.unlinkedCount, ticketNumbers: e.ticketNumbers });
    } finally {
      await close();
    }
  })();

  return response;
}

// Direct-cost billing actions get their own streaming handler rather than
// overloading handleStreamingBillingAction with T&M-only params
// (group_by/confirm_unlinked mean nothing here) or direct-cost-only ones
// (markup_percent means nothing there).
async function handleStreamingDirectCostAction(env, body) {
  const {
    action, tenant_id, project_id, direct_cost_id, direct_cost_ids, direct_cost_line_ids, user_id,
    prime_contract_id, markup_percent, group_by,
    billing_period_id, new_billing_period, invoice_number, billing_date
  } = body;
  const haveEntries = direct_cost_id || (Array.isArray(direct_cost_ids) && direct_cost_ids.length > 0) ||
    (Array.isArray(direct_cost_line_ids) && direct_cost_line_ids.length > 0);
  const { response, send, close } = ndjsonResponse(body);

  (async () => {
    try {
      if (!tenant_id || !project_id || !haveEntries) {
        throw new Error('tenant_id, project_id, and direct_cost_id (or direct_cost_ids/direct_cost_line_ids) are required');
      }
      const fn = action === 'generate_direct_cost_invoice' ? generateDirectCostInvoice : pushDirectCostToDraftCO;
      const result = await fn(env, {
        tenantId: tenant_id, projectId: project_id,
        directCostId: direct_cost_id, directCostIds: direct_cost_ids, directCostLineIds: direct_cost_line_ids,
        userId: user_id, primeContractId: prime_contract_id, markupPercent: markup_percent, groupBy: group_by,
        billingPeriodId: billing_period_id,
        newBillingPeriod: new_billing_period && {
          startDate: new_billing_period.start_date,
          endDate: new_billing_period.end_date,
          dueDate: new_billing_period.due_date
        },
        invoiceNumber: invoice_number,
        billingDate: billing_date,
        onProgress: (evt) => send({ type: 'progress', ...evt })
      });
      await send({ type: 'done', result });
    } catch (e) {
      await send({ type: 'error', error: e.message, code: e.code });
    } finally {
      await close();
    }
  })();

  return response;
}

// Commitments get their own streaming handler for the same reason direct
// costs did — the param shape (commitment_id(s)/commitment_line_ids, no
// group_by concerns beyond per_commitment/per_line_item/total) doesn't fit
// either of the other two handlers cleanly.
async function handleStreamingCommitmentAction(env, body) {
  const {
    action, tenant_id, project_id, commitment_id, commitment_ids, commitment_line_ids, user_id,
    prime_contract_id, markup_percent, group_by,
    billing_period_id, new_billing_period, invoice_number, billing_date
  } = body;
  const haveEntries = commitment_id || (Array.isArray(commitment_ids) && commitment_ids.length > 0) ||
    (Array.isArray(commitment_line_ids) && commitment_line_ids.length > 0);
  const { response, send, close } = ndjsonResponse(body);

  (async () => {
    try {
      if (!tenant_id || !project_id || !haveEntries) {
        throw new Error('tenant_id, project_id, and commitment_id (or commitment_ids/commitment_line_ids) are required');
      }
      const fn = action === 'generate_commitment_invoice' ? generateCommitmentInvoice : pushCommitmentToDraftCO;
      const result = await fn(env, {
        tenantId: tenant_id, projectId: project_id,
        commitmentId: commitment_id, commitmentIds: commitment_ids, commitmentLineIds: commitment_line_ids,
        userId: user_id, primeContractId: prime_contract_id, markupPercent: markup_percent, groupBy: group_by,
        billingPeriodId: billing_period_id,
        newBillingPeriod: new_billing_period && {
          startDate: new_billing_period.start_date,
          endDate: new_billing_period.end_date,
          dueDate: new_billing_period.due_date
        },
        invoiceNumber: invoice_number,
        billingDate: billing_date,
        onProgress: (evt) => send({ type: 'progress', ...evt })
      });
      await send({ type: 'done', result });
    } catch (e) {
      await send({ type: 'error', error: e.message, code: e.code });
    } finally {
      await close();
    }
  })();

  return response;
}

// Invoices an already-existing, already-approved Change Order LEDGER didn't
// build itself (Ben's ask 2026-09-23/24) — see invoiceExistingChangeOrder's
// own comment in app.js for the real scope/gap (no billing_records tracking
// possible for a CO with no underlying T&M/DC source).
async function handleStreamingInvoiceExistingCoAction(env, body) {
  const {
    project_id, contract_id, change_order_id,
    billing_period_id, new_billing_period, invoice_number, billing_date
  } = body;
  const { response, send, close } = ndjsonResponse(body);

  (async () => {
    try {
      if (!project_id || !contract_id || !change_order_id) {
        throw new Error('project_id, contract_id, and change_order_id are required');
      }
      const result = await invoiceExistingChangeOrder(env, {
        projectId: project_id, contractId: contract_id, changeOrderId: change_order_id,
        billingPeriodId: billing_period_id,
        newBillingPeriod: new_billing_period && {
          startDate: new_billing_period.start_date,
          endDate: new_billing_period.end_date,
          dueDate: new_billing_period.due_date
        },
        invoiceNumber: invoice_number,
        billingDate: billing_date,
        onProgress: (evt) => send({ type: 'progress', ...evt })
      });
      await send({ type: 'done', result });
    } catch (e) {
      await send({ type: 'error', error: e.message, code: e.code });
    } finally {
      await close();
    }
  })();

  return response;
}

// Combined billing (Ben's ask 2026-09-16) — "pick an action first, then
// aggregate T&M tickets AND direct costs into one submission" instead of the
// old per-source tab flow. Gets its own streaming handler for the same reason
// the direct-cost one did: the param shape genuinely differs (both entry_ids
// AND direct_cost_ids may be present together, plus group_by/rate_overrides
// AND markup_percent may both matter on the same request).
async function handleStreamingCombinedAction(env, body, ctx) {
  const {
    action, tenant_id, project_id, entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids, user_id,
    prime_contract_id, confirm_unlinked, group_by, rate_overrides, edited_tm_lines,
    markup_percent, cm_markup_percent, dc_group_by, edited_dc_lines, cm_group_by, edited_cm_lines,
    title, billing_period_id, new_billing_period, invoice_number, billing_date, standalone, material_lines, owner_vendor_id, line_order,
    accounting_method, contractor_id, architect_id, backup_files
  } = body;
  const haveEntries = [entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids, material_lines]
    .some(a => Array.isArray(a) && a.length > 0);
  const { response, send, close } = ndjsonResponse(body);

  const work = (async () => {
    try {
      if (!tenant_id || !project_id || !haveEntries) {
        throw new Error('tenant_id, project_id, and at least one T&M ticket, direct cost, or commitment are required');
      }
      // standalone: a new Prime Contract per invoice instead of a CO (generateStandaloneInvoice).
      const fn = action === 'generate_combined_invoice' ? (standalone ? generateStandaloneInvoice : generateCombinedInvoice) : pushCombinedToDraftCO;
      const result = await fn(env, {
        tenantId: tenant_id, projectId: project_id,
        entryIds: entry_ids || [], directCostIds: direct_cost_ids || [], directCostLineIds: direct_cost_line_ids || [],
        commitmentIds: commitment_ids || [], commitmentLineIds: commitment_line_ids || [],
        materialLines: materialLinesFrom(material_lines),
        ownerVendorId: owner_vendor_id || null,
        // Standalone contract setup (2026-11-02): unit (default) or amount billing, contractor, architect/engineer.
        accountingMethod: accounting_method === 'amount' ? 'amount' : 'unit',
        contractorId: contractor_id || null, architectId: architect_id || null,
        lineOrder: Array.isArray(line_order) ? line_order.map(String) : null,
        // Direct cost / commitment backup the PM picked (2026-11-11): [{ source, recordId, fileId }], max 50.
        backupFiles: Array.isArray(backup_files) ? backup_files.slice(0, 50) : [],
        cmGroupBy: cm_group_by, editedCmLines: edited_cm_lines, cmMarkupPercent: cm_markup_percent,
        userId: user_id, primeContractId: prime_contract_id, confirmUnlinked: !!confirm_unlinked,
        groupBy: group_by, rateOverrides: rate_overrides, editedTmLines: edited_tm_lines,
        markupPercent: markup_percent, dcGroupBy: dc_group_by, editedDcLines: edited_dc_lines, title,
        billingPeriodId: billing_period_id,
        newBillingPeriod: new_billing_period && {
          startDate: new_billing_period.start_date,
          endDate: new_billing_period.end_date,
          dueDate: new_billing_period.due_date
        },
        invoiceNumber: invoice_number,
        billingDate: billing_date,
        onProgress: (evt) => send({ type: 'progress', ...evt })
      });
      await send({ type: 'done', result });
    } catch (e) {
      await send({ type: 'error', error: e.message, code: e.code, unlinkedCount: e.unlinkedCount, ticketNumbers: e.ticketNumbers, runs: e.runs });
    } finally {
      await close();
    }
  })();
  // If the browser drops mid-run, Cloudflare gives the run up to 30 more
  // seconds instead of stopping it where it is (2026-11-23, 562949955461743).
  ctx?.waitUntil?.(work);

  return response;
}

// T&M materials from the sidebar: [{id, unit_cost, wbs_code_id, description?}] (`amount` from older sidebars).
function materialLinesFrom(list) {
  return (Array.isArray(list) ? list : []).map(m => ({
    id: m?.id, amount: m?.amount, unitCost: m?.unit_cost, wbsCodeId: m?.wbs_code_id, description: m?.description
  }));
}
function materialAmountsFrom(list) {
  const out = {};
  for (const m of Array.isArray(list) ? list : []) if (m?.id != null) out[String(m.id)] = m.amount;
  return out;
}
const materialIdsFrom = (list) => (Array.isArray(list) ? list : []).map(m => m?.id).filter(id => id != null);

async function handleGenericProcore(env, body) {
  const { status, data } = await procoreRequest(env, body.method, body.path, body.data);
  return json(data, status);
}

async function handleGenericDb(env, body) {
  const { query, params } = body;
  if (!query || typeof query !== 'string') {
    return json({ error: 'query (SQL string) is required' }, 400);
  }
  const rows = await dbQuery(env, query, params);
  return json(rows, 200);
}

const BILLING_ACTIONS = new Set([
  'preview_billing', 'generate_invoice', 'push_to_draft_co',
  'preview_direct_cost_billing', 'generate_direct_cost_invoice', 'push_direct_cost_to_draft_co',
  'preview_commitment_billing', 'generate_commitment_invoice', 'push_commitment_to_draft_co',
  'preview_combined_billing', 'generate_combined_invoice', 'push_combined_to_draft_co'
]);

async function handleAction(env, body, ctx) {
  const { action } = body;

  // Anything queued to be budgeted / written off / marked already billed
  // tonight can't be billed meanwhile (queue.js). DB only.
  if (BILLING_ACTIONS.has(action) && body.project_id) {
    const ids = (a) => (Array.isArray(a) ? a.map(String) : []);
    const conflicts = await queuedConflicts(env, {
      tenantId: String(body.tenant_id || env.PROCORE_COMPANY_ID), projectId: body.project_id,
      entryIds: ids(body.entry_ids), directCostIds: ids(body.direct_cost_ids), directCostLineIds: ids(body.direct_cost_line_ids),
      commitmentLineIds: ids(body.commitment_line_ids),
      materialIds: [...ids((body.material_lines || []).map(m => m?.id)), ...ids((body.materials || []).map(m => m?.id))]
    });
    if (conflicts.length > 0) {
      const what = { written_off: 'written off', budgeted: 'budgeted', already_billed: 'marked already billed' };
      return json({
        error: `${conflicts.map(c => `${c.label || c.item_key} (to be ${what[c.action]})`).slice(0, 5).join(', ')}` +
          `${conflicts.length > 5 ? '…' : ''} ${conflicts.length === 1 ? 'is' : 'are'} queued for tonight, so can't be billed. Cancel the queued mark first, or deselect.`,
        code: 'QUEUED_FOR_TONIGHT'
      }, 400);
    }
  }

  // The sidebar already has every list loaded — it sends its record counts
  // here so the portfolio stays current at no extra Procore cost.
  if (action === 'save_portfolio_counts') {
    const { tenant_id, project_id, counts } = body;
    if (!tenant_id || !project_id || !counts) return json({ error: 'tenant_id, project_id and counts are required' }, 400);
    await saveProjectCounts(env, String(tenant_id), project_id, counts);
    return json({ ok: true }, 200);
  }


  if (action === 'revert_to_unbilled') {
    const { tenant_id, project_id, entry_id, include_billed, include_written_off, include_budgeted, include_billed_outside } = body;
    if (!tenant_id || !project_id || !entry_id) {
      return json({ error: 'tenant_id, project_id, and entry_id are required' }, 400);
    }
    const result = await revertToUnbilled(env, {
      tenantId: tenant_id, projectId: project_id, entryId: entry_id,
      includeBilled: !!include_billed, includeWrittenOff: !!include_written_off, includeBudgeted: !!include_budgeted,
      includeBilledOutside: !!include_billed_outside,
      // pm/accounting: only their own marks (set server-side in the session branch).
      onlyReconciledBy: body.only_reconciled_by ?? null
    });
    return json(result, 200);
  }

  if (action === 'revert_direct_cost') {
    const { tenant_id, project_id, direct_cost_id, include_billed, include_written_off, include_budgeted, include_billed_outside } = body;
    if (!tenant_id || !project_id || !direct_cost_id) {
      return json({ error: 'tenant_id, project_id, and direct_cost_id are required' }, 400);
    }
    const result = await revertDirectCost(env, {
      tenantId: tenant_id, projectId: project_id, directCostId: direct_cost_id,
      includeBilled: !!include_billed, includeWrittenOff: !!include_written_off, includeBudgeted: !!include_budgeted,
      includeBilledOutside: !!include_billed_outside,
      // pm/accounting: only their own marks (set server-side in the session branch).
      onlyReconciledBy: body.only_reconciled_by ?? null
    });
    return json(result, 200);
  }

  if (action === 'revert_material') {
    const { tenant_id, project_id, material_id, include_billed, include_written_off, include_budgeted, include_billed_outside } = body;
    if (!tenant_id || !project_id || !material_id) {
      return json({ error: 'tenant_id, project_id, and material_id are required' }, 400);
    }
    const result = await revertMaterial(env, {
      tenantId: tenant_id, projectId: project_id, materialId: material_id,
      includeBilled: !!include_billed, includeWrittenOff: !!include_written_off, includeBudgeted: !!include_budgeted,
      includeBilledOutside: !!include_billed_outside,
      onlyReconciledBy: body.only_reconciled_by ?? null
    });
    return json(result, 200);
  }

  // Who a standalone invoice bills on a project with no approved Prime Contract.
  if (action === 'billing_context') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    return json(await billingContext(env, { projectId: project_id }), 200);
  }

  // The project's budgeted budget codes — the T&M material code dropdown.
  // Project Directory people, for adding an installer rate (Project Settings).
  if (action === 'list_project_people') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    return json({ people: await listProjectPeople(env, { projectId: project_id }) }, 200);
  }
  if (action === 'list_budget_codes') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    return json({ codes: await listBudgetCodes(env, { projectId: project_id }) }, 200);
  }

  if (action === 'revert_commitment') {
    const { tenant_id, project_id, commitment_id, include_billed, include_written_off, include_budgeted, include_billed_outside } = body;
    if (!tenant_id || !project_id || !commitment_id) {
      return json({ error: 'tenant_id, project_id, and commitment_id are required' }, 400);
    }
    const result = await revertCommitment(env, {
      tenantId: tenant_id, projectId: project_id, commitmentId: commitment_id,
      includeBilled: !!include_billed, includeWrittenOff: !!include_written_off, includeBudgeted: !!include_budgeted,
      includeBilledOutside: !!include_billed_outside,
      // pm/accounting: only their own marks (set server-side in the session branch).
      onlyReconciledBy: body.only_reconciled_by ?? null
    });
    return json(result, 200);
  }

  // LEDGER's Procore usage this hour, for the loading animation (procore.js).
  // Reads LEDGER's own count — no Procore call.
  if (action === 'rate_status') {
    return json(await rateStatus(env), 200);
  }

  // Queued reconciling (queue.js, Ben 2026-11-19): Budgeted / Written off /
  // Already Billed are saved here and done overnight. No Procore calls.
  if (action === 'queue_reconcile') {
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    try {
      return json(await queueReconcile(env, {
        tenantId: String(body.tenant_id || env.PROCORE_COMPANY_ID), projectId: body.project_id,
        action: body.reconcile_action, items: body.items, userId: body.user_id,
        options: {
          reasonCategory: body.reason_category, reasonNotes: body.reason_notes,
          notes: body.notes, invoiceNumber: body.invoice_number
        }
      }), 200);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }
  if (action === 'reconcile_queue_state') {
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    return json({ items: await queueState(env, { tenantId: String(body.tenant_id || env.PROCORE_COMPANY_ID), projectId: body.project_id }) }, 200);
  }
  if (action === 'cancel_queued_reconcile') {
    if (!body.project_id || !body.kind || body.key == null) return json({ error: 'project_id, kind and key are required' }, 400);
    try {
      return json(await cancelQueued(env, {
        tenantId: String(body.tenant_id || env.PROCORE_COMPANY_ID), projectId: body.project_id,
        kind: body.kind, key: body.key, onlyRequestedBy: body.only_reconciled_by || null
      }), 200);
    } catch (e) {
      return json({ error: e.message }, 403);
    }
  }

  // Write-offs (Ben's ask 2026-09-17) — pure LEDGER bookkeeping, no Procore
  // writes, so this is a plain (non-streamed) action like revert_to_unbilled.
  // Since 2026-11-19 the sidebar queues these instead (queue_reconcile); the
  // three direct actions stay for service-key callers and overnight runs.
  if (action === 'write_off_records') {
    const {
      tenant_id, project_id, entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids,
      user_id, reason_category, reason_notes, invoice_number, materials
    } = body;
    const haveEntries = (Array.isArray(materials) && materials.length > 0) || (Array.isArray(entry_ids) && entry_ids.length > 0) ||
      (Array.isArray(direct_cost_ids) && direct_cost_ids.length > 0) ||
      (Array.isArray(direct_cost_line_ids) && direct_cost_line_ids.length > 0) ||
      (Array.isArray(commitment_ids) && commitment_ids.length > 0) ||
      (Array.isArray(commitment_line_ids) && commitment_line_ids.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and entry_ids, direct_cost_ids/direct_cost_line_ids, or commitment_ids/commitment_line_ids are required' }, 400);
    }
    try {
      const result = await writeOffRecords(env, {
        tenantId: tenant_id, projectId: project_id, entryIds: entry_ids || [], directCostIds: direct_cost_ids || [],
        directCostLineIds: direct_cost_line_ids || [], commitmentIds: commitment_ids || [], commitmentLineIds: commitment_line_ids || [],
        materialIds: materialIdsFrom(materials), materialAmounts: materialAmountsFrom(materials),
        userId: user_id, reasonCategory: reason_category, reasonNotes: reason_notes, invoiceNumber: invoice_number
      });
      return json(result, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  // "Already Billed" (Ben's ask 2026-09-25) — same shape as Mark as Budgeted,
  // recorded as billed on an invoice LEDGER didn't create.
  if (action === 'mark_already_billed') {
    const {
      tenant_id, project_id, entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids,
      user_id, notes, invoice_number, materials
    } = body;
    const haveEntries = [entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids, materials]
      .some(a => Array.isArray(a) && a.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and at least one item are required' }, 400);
    }
    try {
      const result = await markAsAlreadyBilled(env, {
        tenantId: tenant_id, projectId: project_id, entryIds: entry_ids || [], directCostIds: direct_cost_ids || [],
        directCostLineIds: direct_cost_line_ids || [], commitmentIds: commitment_ids || [], commitmentLineIds: commitment_line_ids || [],
        materialIds: materialIdsFrom(materials), materialAmounts: materialAmountsFrom(materials),
        userId: user_id, notes, invoiceNumber: invoice_number
      });
      return json(result, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  // "Mark as Budgeted" (Ben's ask 2026-09-21) — same shape as write-offs,
  // just a different status and a plain note instead of a reason category.
  if (action === 'mark_as_budgeted') {
    const {
      tenant_id, project_id, entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids,
      user_id, notes, materials
    } = body;
    const haveEntries = (Array.isArray(materials) && materials.length > 0) || (Array.isArray(entry_ids) && entry_ids.length > 0) ||
      (Array.isArray(direct_cost_ids) && direct_cost_ids.length > 0) ||
      (Array.isArray(direct_cost_line_ids) && direct_cost_line_ids.length > 0) ||
      (Array.isArray(commitment_ids) && commitment_ids.length > 0) ||
      (Array.isArray(commitment_line_ids) && commitment_line_ids.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and entry_ids, direct_cost_ids/direct_cost_line_ids, or commitment_ids/commitment_line_ids are required' }, 400);
    }
    try {
      const result = await markAsBudgeted(env, {
        tenantId: tenant_id, projectId: project_id, entryIds: entry_ids || [], directCostIds: direct_cost_ids || [],
        directCostLineIds: direct_cost_line_ids || [], commitmentIds: commitment_ids || [], commitmentLineIds: commitment_line_ids || [],
        materialIds: materialIdsFrom(materials), materialAmounts: materialAmountsFrom(materials),
        userId: user_id, notes
      });
      return json(result, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  if (action === 'list_pending_tickets') {
    const { tenant_id, project_id } = body;
    if (!tenant_id || !project_id) {
      return json({ error: 'tenant_id and project_id are required' }, 400);
    }
    const tickets = await listPendingTickets(env, { tenantId: tenant_id, projectId: project_id, me: body.user_id || null });
    // Opening a project in the sidebar keeps its portfolio row current.
    ctx?.waitUntil(refreshIfStale(env, tenant_id, project_id).catch(() => {}));
    return json(tickets, 200);
  }

  // The optional backup picker (2026-11-11): files on the direct costs / commitments being billed.
  if (action === 'list_backup_files') {
    const { project_id, direct_cost_ids, commitment_ids } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    const ids = (a) => (Array.isArray(a) ? a.map(String).filter(x => /^\d{1,20}$/.test(x)).slice(0, 40) : []);
    return json({ records: await listBackupFiles(env, { projectId: project_id, directCostIds: ids(direct_cost_ids), commitmentIds: ids(commitment_ids) }) }, 200);
  }

  // The side panel on an owner invoice: what LEDGER billed onto it, and each record's files.
  if (action === 'invoice_detail') {
    const { tenant_id, project_id, invoice_id } = body;
    if (!tenant_id || !project_id || !invoice_id) {
      return json({ error: 'tenant_id, project_id, and invoice_id are required' }, 400);
    }
    return json(await invoicePanelDetail(env, { tenantId: tenant_id, projectId: project_id, invoiceId: invoice_id }), 200);
  }

  // Delete a LEDGER invoice / draft CO run (invoicedelete.js, 2026-11-11).
  if (action === 'list_ledger_runs') {
    const { tenant_id, project_id } = body;
    if (!tenant_id || !project_id) return json({ error: 'tenant_id and project_id are required' }, 400);
    return json({ runs: await listLedgerRuns(env, { tenantId: tenant_id, projectId: project_id }) }, 200);
  }
  if (action === 'plan_run_deletion' || action === 'delete_ledger_run') {
    const { tenant_id, project_id, invoice_id, change_order_id } = body;
    const idOk = (v) => v == null || /^\d{1,20}$/.test(String(v));
    if (!tenant_id || !project_id || (!invoice_id && !change_order_id) || !idOk(invoice_id) || !idOk(change_order_id)) {
      return json({ error: 'tenant_id, project_id, and an invoice_id or change_order_id are required' }, 400);
    }
    const args = {
      tenantId: tenant_id, projectId: project_id,
      invoiceId: invoice_id ? String(invoice_id) : null,
      changeOrderId: invoice_id ? null : String(change_order_id),
      // pm/accounting: only runs they billed (set server-side in the session branch).
      onlyReconciledBy: body.only_reconciled_by ?? null
    };
    if (action === 'plan_run_deletion') return json(await planRunDeletion(env, args), 200);
    const log = [];
    const result = await deleteRun(env, { ...args, onProgress: (e) => log.push(e.message) });
    console.log(`[delete-run] project ${project_id} ${invoice_id ? `invoice ${invoice_id}` : `draft CO ${change_order_id}`} by ${body.user_id || 'service'}: ${JSON.stringify(result)}`);
    return json({ ...result, log }, 200);
  }

  if (action === 'ticket_detail') {
    const { tenant_id, project_id, entry_id } = body;
    if (!tenant_id || !project_id || !entry_id) {
      return json({ error: 'tenant_id, project_id, and entry_id are required' }, 400);
    }
    const detail = await ticketDetail(env, { tenantId: tenant_id, projectId: project_id, entryId: entry_id });
    return json(detail, 200);
  }

  if (action === 'set_project_billing_mode') {
    const { tenant_id, project_id, billing_mode, user_id } = body;
    if (!tenant_id || !project_id) {
      return json({ error: 'tenant_id and project_id are required' }, 400);
    }
    const result = await setProjectBillingMode(env, {
      tenantId: tenant_id, projectId: project_id, billingMode: billing_mode, userId: user_id
    });
    return json(result, 200);
  }

  if (action === 'get_project_settings') {
    const { tenant_id, project_id } = body;
    if (!tenant_id || !project_id) return json({ error: 'tenant_id and project_id are required' }, 400);
    return json(await getProjectSettings(env, { tenantId: tenant_id, projectId: project_id }), 200);
  }

  if (action === 'save_project_settings') {
    const { tenant_id, project_id, user_id, settings } = body;
    if (!tenant_id || !project_id || !settings) return json({ error: 'tenant_id, project_id and settings are required' }, 400);
    try {
      return json(await saveProjectSettings(env, { tenantId: tenant_id, projectId: project_id, userId: user_id, settings }), 200);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }

  // HANDOFF → LEDGER: set a project's T&M bill rates (only the time types
  // given). See HANDOFF's README, "LEDGER: project T&M rates".
  if (action === 'set_project_rates') {
    const { tenant_id, project_id, user_id, rates } = body;
    if (!tenant_id || !project_id || !rates) return json({ error: 'tenant_id, project_id and rates are required' }, 400);
    try {
      return json({ rates: await setProjectRates(env, { tenantId: tenant_id, projectId: project_id, userId: user_id, rates }) }, 200);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }

  if (action === 'list_prime_contracts') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    const contracts = await listPrimeContracts(env, { projectId: project_id });
    return json(contracts, 200);
  }

  if (action === 'list_billing_periods') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    const periods = await listBillingPeriods(env, { projectId: project_id });
    return json(periods, 200);
  }

  if (action === 'next_invoice_number') {
    const { project_id } = body;
    if (!project_id) return json({ error: 'project_id is required' }, 400);
    const next = await nextInvoiceNumber(env, { projectId: project_id });
    return json({ next }, 200);
  }

  // Preview/edit step (Ben's ask 2026-09-15) — computes exactly what a real
  // push would create, without touching Procore. Not streamed: it's reads +
  // computation only, no long Procore write sequence to report progress on.
  if (action === 'preview_billing') {
    const { tenant_id, project_id, entry_id, entry_ids, group_by, rate_overrides } = body;
    if (!tenant_id || !project_id || !(entry_id || (Array.isArray(entry_ids) && entry_ids.length > 0))) {
      return json({ error: 'tenant_id, project_id, and entry_id (or entry_ids) are required' }, 400);
    }
    try {
      const preview = await previewBilling(env, {
        tenantId: tenant_id, projectId: project_id, entryId: entry_id, entryIds: entry_ids,
        groupBy: group_by, rateOverrides: rate_overrides
      });
      return json(preview, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  // Both billing actions take entry_id (single) OR entry_ids (array) — the
  // frontend's multi-select sends entry_ids; app.js normalizes either shape.
  // Streamed as NDJSON (see ndjsonResponse) so the panel gets live progress —
  // "CE created", "CO created", per-line-item progress — instead of one
  // silent wait for the whole batch.
  if (action === 'generate_invoice' || action === 'push_to_draft_co') {
    return await handleStreamingBillingAction(env, body);
  }

  // Direct costs (Ben's ask 2026-09-15/16) — same list/detail/preview/commit
  // shape as T&M tickets, parallel actions rather than overloading the T&M
  // ones (see app.js for why they're separate functions).
  if (action === 'list_pending_direct_costs') {
    const { tenant_id, project_id } = body;
    if (!tenant_id || !project_id) {
      return json({ error: 'tenant_id and project_id are required' }, 400);
    }
    const result = await listPendingDirectCosts(env, { tenantId: tenant_id, projectId: project_id, me: body.user_id || null });
    return json(result, 200);
  }

  if (action === 'direct_cost_line_detail') {
    const { tenant_id, project_id, direct_cost_id } = body;
    if (!tenant_id || !project_id || !direct_cost_id) {
      return json({ error: 'tenant_id, project_id and direct_cost_id are required' }, 400);
    }
    const result = await directCostLineDetail(env, { tenantId: tenant_id, projectId: project_id, directCostId: direct_cost_id });
    return json(result, 200);
  }

  if (action === 'preview_direct_cost_billing') {
    const { tenant_id, project_id, direct_cost_ids, direct_cost_line_ids, markup_percent, group_by } = body;
    const haveEntries = (Array.isArray(direct_cost_ids) && direct_cost_ids.length > 0) ||
      (Array.isArray(direct_cost_line_ids) && direct_cost_line_ids.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and direct_cost_ids or direct_cost_line_ids are required' }, 400);
    }
    try {
      const preview = await previewDirectCostBilling(env, {
        tenantId: tenant_id, projectId: project_id, directCostIds: direct_cost_ids, directCostLineIds: direct_cost_line_ids,
        markupPercent: markup_percent, groupBy: group_by
      });
      return json(preview, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  if (action === 'generate_direct_cost_invoice' || action === 'push_direct_cost_to_draft_co') {
    return await handleStreamingDirectCostAction(env, body);
  }

  if (action === 'invoice_existing_change_order') {
    return await handleStreamingInvoiceExistingCoAction(env, body);
  }

  // Commitments / subcontractor invoices (Ben's ask 2026-09-24) — same
  // list/detail/preview/commit shape as direct costs, parallel actions rather
  // than overloading the direct-cost ones (see app.js for why).
  if (action === 'list_commitments') {
    const { tenant_id, project_id } = body;
    if (!tenant_id || !project_id) {
      return json({ error: 'tenant_id and project_id are required' }, 400);
    }
    const result = await listCommitments(env, { tenantId: tenant_id, projectId: project_id, me: body.user_id || null });
    return json(result, 200);
  }

  if (action === 'project_reconciliation') {
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    return json(await projectReconciliation(env, String(env.PROCORE_COMPANY_ID), body.project_id), 200);
  }

  if (action === 'search_projects') {
    return json({ projects: await searchProjects(env, String(env.PROCORE_COMPANY_ID), body.query) }, 200);
  }

  if (action === 'commitment_line_detail') {
    const { tenant_id, project_id, commitment_id } = body;
    if (!tenant_id || !project_id || !commitment_id) {
      return json({ error: 'tenant_id, project_id and commitment_id are required' }, 400);
    }
    const result = await commitmentLineDetail(env, { tenantId: tenant_id, projectId: project_id, commitmentId: commitment_id });
    return json(result, 200);
  }

  if (action === 'preview_commitment_billing') {
    const { tenant_id, project_id, commitment_ids, commitment_line_ids, markup_percent, group_by } = body;
    const haveEntries = (Array.isArray(commitment_ids) && commitment_ids.length > 0) ||
      (Array.isArray(commitment_line_ids) && commitment_line_ids.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and commitment_ids or commitment_line_ids are required' }, 400);
    }
    try {
      const preview = await previewCommitmentBilling(env, {
        tenantId: tenant_id, projectId: project_id, commitmentIds: commitment_ids, commitmentLineIds: commitment_line_ids,
        markupPercent: markup_percent, groupBy: group_by
      });
      return json(preview, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code }, 400);
    }
  }

  if (action === 'generate_commitment_invoice' || action === 'push_commitment_to_draft_co') {
    return await handleStreamingCommitmentAction(env, body);
  }

  // Combined billing (Ben's ask 2026-09-16) — the action-first flow that
  // aggregates T&M tickets AND direct costs into one CE/CO/invoice.
  if (action === 'preview_combined_billing') {
    const {
      tenant_id, project_id, entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids,
      group_by, rate_overrides, markup_percent, cm_markup_percent, dc_group_by, cm_group_by, title, material_lines
    } = body;
    const haveEntries = [entry_ids, direct_cost_ids, direct_cost_line_ids, commitment_ids, commitment_line_ids, material_lines]
      .some(a => Array.isArray(a) && a.length > 0);
    if (!tenant_id || !project_id || !haveEntries) {
      return json({ error: 'tenant_id, project_id, and at least one T&M ticket, direct cost, or commitment are required' }, 400);
    }
    try {
      const preview = await previewCombinedBilling(env, {
        tenantId: tenant_id, projectId: project_id, entryIds: entry_ids || [], directCostIds: direct_cost_ids || [],
        directCostLineIds: direct_cost_line_ids || [], commitmentIds: commitment_ids || [], commitmentLineIds: commitment_line_ids || [],
        materialLines: materialLinesFrom(material_lines),
        groupBy: group_by, rateOverrides: rate_overrides, markupPercent: markup_percent, cmMarkupPercent: cm_markup_percent,
        dcGroupBy: dc_group_by, cmGroupBy: cm_group_by, title
      });
      return json(preview, 200);
    } catch (e) {
      return json({ error: e.message, code: e.code, runs: e.runs }, 400);
    }
  }

  if (action === 'generate_combined_invoice' || action === 'push_combined_to_draft_co') {
    return await handleStreamingCombinedAction(env, body, ctx);
  }

  // A failed or cut-off billing run's items stay blocked until a person has
  // checked Procore and releases them (reservations.js). Needs write access.
  if (action === 'release_billing_run') {
    const { tenant_id, project_id, run_id } = body;
    if (!tenant_id || !project_id || !/^[0-9a-f-]{36}$/i.test(String(run_id || ''))) {
      return json({ error: 'tenant_id, project_id and run_id are required' }, 400);
    }
    try {
      return json(await releaseBillingRun(env, { tenantId: tenant_id, projectId: project_id, runId: run_id, userId: body.user_id }), 200);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }

  return json({ error: `unknown action: ${action}` }, 400);
}

// Company portfolio page (lambwright.github.io/ledger/) — Einbau ID gated,
// never the LEDGER frontend key. Reads stored rows; 'refresh_project' is the
// drill-in, a live refresh of one project.
async function handlePortfolio(request, env) {
  const session = await verifyEinbauSession(request, env);
  if (!session) return json({ error: 'unauthorized' }, 401);
  if (session.blocked) return json({ error: 'Too many failed attempts from this network — try again later.', code: 'blocked' }, 429);
  if (session.denied) return json({ error: NO_ACCESS_MESSAGE, code: 'no_ledger_access' }, 403);
  const { user, level } = session;
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'body must be JSON' }, 400);
  }
  const tenantId = String(env.PROCORE_COMPANY_ID);
  if (body.action === 'list') {
    return json({
      projects: await listPortfolio(env, tenantId, { includeInactive: body.include_inactive === true }),
      // This person's own view settings (column setup) — see prefs.js.
      prefs: await getPrefs(env, tenantId, user.username).catch(() => ({})),
      // Views LEDGER admins have published for everyone — see views.js.
      sharedViews: await listSharedViews(env, tenantId).catch(() => []),
      // How many notes each project has — see notes.js.
      noteCounts: await noteCounts(env, tenantId).catch(() => ({})),
      // For showing/hiding controls only — every action below re-checks.
      canAddNotes: can.write(level),
      ledgerRole: level,
      isLedgerAdmin: level === 'admin',
      canBulkReconcile: can.bulkReconcile(level, user),
      canPublishViews: can.publishViews(level, user),
      canSourceRecords: can.sourceRecords(level)
    }, 200);
  }
  // Overnight reconciling digest (queue.js, Ben 2026-11-19): what failed to
  // reconcile overnight and why. LEDGER admins only. DB only, no Procore calls.
  if (body.action === 'reconcile_digest' || body.action === 'reconcile_digest_reviewed') {
    if (level !== 'admin') return json({ error: 'Only LEDGER admins can see this.' }, 403);
    if (body.action === 'reconcile_digest') return json(await reconcileDigest(env, { tenantId }), 200);
    return json(await markDigestReviewed(env, { tenantId, items: body.items, userId: user.username }), 200);
  }
  // Bulk reconciliation (bulk.js) — LEDGER admins only, checked here on every
  // call from LEDGER's own /auth/verify result, never from the page.
  if (body.action === 'bulk_reconcile' || body.action === 'reopen_project') {
    if (!can.bulkReconcile(level, user)) {
      return json({ error: 'Only LEDGER admins can do this.' }, 403);
    }
    await markUserActive(env).catch(() => {});
    if (body.action === 'bulk_reconcile') {
      return json(await queueBulkReconciliation(env, tenantId, {
        projectIds: body.project_ids, disposition: body.disposition, notes: body.notes, invoiceNumber: body.invoice_number, user
      }), 200);
    }
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    return json(await reopenProject(env, tenantId, body.project_id, user), 200);
  }
  // Is Active in Procore (deactivate.js) — same permission as bulk reconcile.
  // Setting inactive is queued for the overnight run; setting active again is
  // one Procore request, straight away.
  if (['set_inactive', 'cancel_set_inactive', 'set_active'].includes(body.action)) {
    if (!can.bulkReconcile(level, user)) {
      return json({ error: 'Only LEDGER admins can do this.' }, 403);
    }
    await markUserActive(env).catch(() => {});
    try {
      if (body.action === 'set_inactive') {
        return json(await queueDeactivation(env, tenantId, { projectIds: body.project_ids, user }), 200);
      }
      if (!body.project_id) return json({ error: 'project_id is required' }, 400);
      if (body.action === 'cancel_set_inactive') return json(await cancelDeactivation(env, tenantId, body.project_id), 200);
      return json(await reactivateProject(env, tenantId, body.project_id, user), 200);
    } catch (e) {
      return json({ error: e.message }, e.status === 429 ? 429 : 400);
    }
  }
  // Drill-ins call Procore live — background refreshing pauses for them too,
  // for as long as they run.
  // Two calls, so the money figures come back in seconds: the record recount
  // fetches lines for every billed commitment and can take minutes on a big
  // project (Ben, 2026-10-07). The page asks for counts second.
  if (body.action === 'refresh_project' || body.action === 'refresh_counts') {
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    const stop = keepUserActive(env);
    try {
      if (body.action === 'refresh_project') await refreshProjectSnapshot(env, tenantId, body.project_id);
      else await refreshProjectCounts(env, tenantId, body.project_id);
    } finally {
      stop();
    }
    const rows = await dbQuery(env, 'select * from portfolio_projects where tenant_id = $1 and project_id = $2', [tenantId, String(body.project_id)]);
    return json({ project: rows[0] || null }, 200);
  }
  if (body.action === 'source_records') {
    await markUserActive(env).catch(() => {});
  }
  // Shared dashboard views: anyone can use them; admins and people with the
  // publish_views tool permission publish.
  if (body.action === 'save_shared_view' || body.action === 'delete_shared_view') {
    if (!can.publishViews(level, user)) return json({ error: "You don't have permission to change shared views." }, 403);
    if (body.action === 'delete_shared_view') {
      if (!body.id) return json({ error: 'id is required' }, 400);
      return json(await deleteSharedView(env, tenantId, body.id), 200);
    }
    return json(await saveSharedView(env, tenantId, { id: body.id, name: body.name, config: body.config }, user), 200);
  }
  // Saving your own view settings — every level (it only changes your own view).
  // One month's crew hours and invoicing per project (hours.js) — every level.
  if (body.action === 'month_figures') {
    return json(await monthFigures(env, tenantId, body.month), 200);
  }
  // Hours, invoicing and cost per project per month, for the graphs
  // (history.js) — every level, DB only.
  if (body.action === 'history') {
    return json(await portfolioHistory(env, tenantId), 200);
  }
  // Project notes (notes.js): every level reads them; adding one is a write.
  if (body.action === 'project_notes' || body.action === 'add_project_note') {
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    if (body.action === 'project_notes') return json({ notes: await listNotes(env, tenantId, body.project_id) }, 200);
    if (!can.write(level)) return json({ error: 'You have view-only access to LEDGER.', code: 'view_only' }, 403);
    return json({ notes: await addNote(env, tenantId, body.project_id, body.note, user) }, 200);
  }
  if (body.action === 'save_prefs') {
    return json(await savePref(env, tenantId, user.username, body.key, body.value), 200);
  }
  if (body.action === 'source_records') {
    if (!can.sourceRecords(level)) return json({ error: "You don't have access to LEDGER." }, 403);
    if (!body.project_id) return json({ error: 'project_id is required' }, 400);
    return json(await projectSourceRecords(env, tenantId, body.project_id), 200);
  }
  return json({ error: `unknown action: ${body.action}` }, 400);
}

// A copy of res (headers editable) that calls done() once its body has been
// fully sent — for streamed actions that's when the work actually finishes.
function whenBodyDone(res, done) {
  if (!res.body) {
    done();
    return new Response(null, res);
  }
  // If the page goes away mid-stream flush never runs; keepUserActive's own
  // 15-minute cap ends it then.
  return new Response(res.body.pipeThrough(new TransformStream({ flush() { done(); } })), res);
}

const worker = {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env)
      .then(log => console.log('[scheduled]', log.join('; ') || 'nothing due'))
      .finally(() => flushRateCount(env, true)));
    // Project money to CRM every 15 minutes — no Procore calls (crm.js).
    if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() % 15 === 0) {
      ctx.waitUntil(pushFinancialsToCrm(env)
        .then(msg => msg && console.log('[crm]', msg))
        .catch(e => console.log('[crm] push failed:', e.message)));
    }
  },

  // Every response passes through watchRefusals, which reports the refused
  // ones to HELM's Security tab (security.js).
  async fetch(request, env, ctx) {
    const res = await watchRefusals(request, env, ctx, () => worker.route(request, env, ctx));
    // Save this request's last Procore calls for the rate meter (procore.js);
    // a streamed invoice's later calls save as they go, every few seconds.
    ctx?.waitUntil?.(flushRateCount(env, true).catch(() => {}));
    return res;
  },

  async route(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
    }

    const path = new URL(request.url).pathname;
    if (path === '/procore-webhook') {
      return handleProcoreWebhook(request, env);
    }
    // Parking spot for Procore hook 186829 (the old QuickBooks dashboard hook,
    // procore/v2 — unused since ~April 2026; Ben, 2026-10-07: keep it in case
    // Einbau goes back to QBO at NetSuite renewal). Accepts and discards, so
    // Procore never sees failures and no Einbau data leaves for a vendor.
    if (path === '/crm/project-financials/refresh') {
      return handleCrmRefresh(request, env);
    }
    // Power Automate's morning check for time on retired sub jobs (subjob_alerts.js).
    if (path === '/alerts/wrong-sub-job') {
      return handleSubJobAlerts(request, env);
    }
    if (path === '/procore-webhook-parked') {
      return new Response(null, { status: 204 });
    }
    if (path === '/auth/login' || path === '/auth/verify') {
      try {
        return await proxyAuth(request, env, path);
      } catch (e) {
        return json({ error: 'auth_unavailable' }, 502);
      }
    }
    if (path === '/portfolio') {
      try {
        return await handlePortfolio(request, env);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    const callerKey = request.headers.get('X-Ledger-Service-Key');
    const isFullAccess = env.LEDGER_SERVICE_KEY && callerKey === env.LEDGER_SERVICE_KEY;
    // Sidebar users: actions only — never the raw target:"procore"/"db"
    // passthrough (arbitrary API calls / SQL). LEDGER_SERVICE_KEY (full access)
    // stays server-side only.
    const session = isFullAccess ? null : await verifyEinbauSession(request, env);
    if (!isFullAccess && !session) {
      return json({ error: 'unauthorized' }, 401);
    }
    if (session?.blocked) {
      return json({ error: 'blocked' }, 429);
    }
    if (session?.denied) {
      return json({ error: NO_ACCESS_MESSAGE, code: 'no_ledger_access' }, 403);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'body must be JSON' }, 400);
    }

    try {
      if (session) {
        if (!body.action) return json({ error: 'sidebar sign-ins can only call actions' }, 403);
        // LEDGER level (roles.js), from LEDGER's own /auth/verify — never from the page.
        // Read-only actions are open to every level; anything else needs write
        // access, so an action missing from READ_ACTIONS is closed to viewers.
        if (!READ_ACTIONS.has(body.action) && !can.write(session.level)) {
          return json({ error: 'You have view-only access to LEDGER.', code: 'view_only' }, 403);
        }
        // pm/accounting may only undo their own marks; admin anyone's.
        body.only_reconciled_by = UNDO_ACTIONS.has(body.action) && !can.undoAnyone(session.level)
          ? session.user.username
          : null;
        // Every record is attributed to the signed-in person, never whatever the page sent.
        body.user_id = session.user.username;
        // Background refreshing pauses while people are using LEDGER — for the
        // whole request, streamed invoices included (see keepUserActive).
        const stop = keepUserActive(env);
        let res;
        try {
          res = await handleAction(env, body, ctx);
        } catch (e) {
          stop();
          throw e;
        }
        const out = whenBodyDone(res, stop);
        if (session.refreshedToken) out.headers.set('X-Refreshed-Token', session.refreshedToken);
        return out;
      }
      if (body.target === 'db') {
        return await handleGenericDb(env, body);
      }
      if (body.target === 'procore') {
        return await handleGenericProcore(env, body);
      }
      if (body.action) {
        return await handleAction(env, body, ctx);
      }
      // Backward compatibility: every call made before "target"/"action" existed
      // was an implicit Procore passthrough.
      return await handleGenericProcore(env, body);
    } catch (e) {
      // generate_invoice/push_to_draft_co never throw up to here — they're
      // streamed (see handleStreamingBillingAction), and report UNLINKED_TIMECARDS
      // / NON_BILLABLE_PROJECT as a {type:'error'} line inside their own stream.
      // Everything else (list_pending_tickets, ticket_detail, etc.) lands here.
      console.log('[error]', body?.action || body?.target || 'passthrough', body?.project_id || '', e.message);
      return json({ error: e.message }, 500);
    }
  }
};

export default worker;
