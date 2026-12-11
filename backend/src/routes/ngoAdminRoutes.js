import { Router } from 'express';
import multer from 'multer';
import { authenticateRole } from '../middleware/authMiddleware.js';
import {
  listNgoSuspense, linkSuspenseToDonor, markSuspenseUnmatched, searchDonorsForSuspense,
} from '../controllers/bankAuditController.js';
import {
  getFullDonorDetail,
  getDonorReceipts,
  getDonorFollowups,
  getDonorTransactions,
} from '../controllers/ngoAdminController.js';
import {
  getHideOldDonors,
  setHideOldDonors,
  getHideOldDonorsSchedule,
  setHideOldDonorsSchedule,
} from '../controllers/oldDonorVisibilityController.js';
import {
  listSsReplyLeads,
  addSsReplyLeadToStation,
  aiScoreSsLead,
  aiScoreSsLeadsBatch,
  ssLeadStats,
  bulkAddSsReplyLeads,
} from '../controllers/ssLeadAdminController.js';
import {
  previewUniqueDonors,
  addUniqueDonorsToBsct,
  listUniqueDonorAdditions,
  restoreUniqueDonorAddition,
} from '../controllers/uniqueDonorController.js';
import {
  previewStationTransfer,
  transferStationLeads,
  previewMultiStationTransfer,
  transferMultiStationLeads,
  listStationTransfers,
  listStationTransferDonors,
  restoreStationTransfer,
} from '../controllers/stationTransferController.js';
import {
  generateMonthlyRun,
  listMonthlyRuns,
  getMonthlyRun,
  getMonthlySummary,
  listMonthlyDonors,
  listMonthlyFros,
  listMonthlyStations,
  assignMonthlyDonors,
  revertMonthlyAllocations,
  getMonthlyDonorReport,
} from '../controllers/monthlyAllocationController.js';
import { getReactivationMaster } from '../controllers/reactivationMasterController.js';
import {
  getFroWorkers,
  getAccessibleNgos,
  getAssignments,
  setTarget,
  getTargets,
  transferDonorCredit,
  getDashboard,
  getDailyTarget,
  getFroWiseCollection,
  setAchievedTarget,
  setIncentive,
  getAccountsPending,
  verifyLeadDone,
  getStations,
  saveStationAssignment,
  removeStationAssignment,
  removeStationByName,
  createStationHandler,
  reassignStationFro,
  updateStationNgos,
  getStationStats,
  getDonorsByStation,
  getDonorsByNgo,
  getDonorsByFro,
  getNewData,
  distributeNewData,
  cleanupNewData,
  resetFreshData,
  getDataOverview,
  getAlerts,
  acknowledgeAlert,
  getRejectedLeads,
  acknowledgeRejectedLead,
  getDataRequests,
  resolveDataRequest,
  transferStationData,
  highTierDistribute,
  convertStationToHighTier,
  getHighTierBatches,
  highTierRestore,
  highTierMove,
  returnTransferEarly,
  getTransferHistory,
  getTransferDonors,
  getIncentives,
  getVerificationFroWise,
  getFroPerformance,
  getFroDailyStats,
  masterSearch,
  getCallAnalytics,
  getFroSummary,
  seedStations,
  cleanupOrphanedStations,
  bulkRenameStations,
  getStationRenameLog,
  uploadOldData,
  uploadOldDataForStation,
  // NEW Dashboard APIs
  getTLDashboard,
  getDonationFunnel,
  getHourlyPerformance,
  getFollowups,
  reassignFollowup,
  updateFollowupDate,
  pauseFro,
  resumeFro,
  notifyFroHandler,
  getTopPerformers,
  getBottomPerformers,
  getAssignedData,
  restoreWrongAssignments,
  getFroHourlyPerformance,
  getStationWiseCollection,
  getTeamWiseCollection,
  ensureStandardNgos,
  getAllNgosForTabs,
  getNonConnectedFresh,
  deleteNonConnectedFresh,
  deleteStationDonors,
  addStationDonor,
} from '../controllers/ngoAdminController.js';
import {
  listTemporaryAccess,
  listFroCandidates,
  getTemporaryAccess,
  createTemporaryAccess,
  extendTemporaryAccess,
  revokeTemporaryAccess,
  validateTemporaryAccess,
} from '../controllers/temporaryAccessController.js';
import {
  addWhatsAppAdminNumber,
  createWhatsAppAdminSession,
  deleteWhatsAppAdminNumber,
  disconnectWhatsAppAdminSession,
  editWhatsAppAdminNumber,
  getWhatsAppAdminOverview,
  getWhatsAppAdminQr,
  getWhatsAppAdminSession,
  listWhatsAppAdminCommands,
  listWhatsAppAdminPending,
  listWhatsAppAdminSessions,
  saveWhatsAppAdminSettings,
  startWhatsAppAdminSession,
} from '../controllers/whatsappAdminController.js';
import {
  listFollowUpLoans,
  listFollowUpLoanFroCandidates,
  previewFollowUpLoan,
  getFollowUpLoan,
  createFollowUpLoan,
  extendFollowUpLoan,
  returnFollowUpLoan,
  revokeFollowUpLoan,
} from '../controllers/followUpLoanController.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();

router.get('/rejected-leads', authenticateRole('admin', 'super_admin'), getRejectedLeads);
router.put('/rejected-leads/:id/acknowledge', authenticateRole('admin', 'super_admin'), acknowledgeRejectedLead);

// Accounts reports need stations/targets/ngos — allow accounts role for these read-only endpoints
router.get('/stations', authenticateRole('admin', 'super_admin', 'accounts'), getStations);
router.get('/targets', authenticateRole('admin', 'super_admin', 'accounts', 'hr'), getTargets);

// Setting an FRO's monthly collection target is a people decision, not an
// accounts one: HR sets it from the roster and Accounts reconciles against it.
// This sits ABOVE the router.use below on purpose — anything registered after
// that line inherits the admin-only guard, which is why a route declared down
// there could not simply be widened in place.
router.post('/targets', authenticateRole('admin', 'super_admin', 'accounts', 'hr'), setTarget);

router.use(authenticateRole('admin', 'super_admin'));
router.get('/ngos', authenticateRole('admin', 'super_admin', 'accounts'), getAccessibleNgos);
router.post('/ngos/ensure', authenticateRole('admin', 'super_admin'), ensureStandardNgos);
router.get('/ngos/all', authenticateRole('admin', 'super_admin', 'accounts'), getAllNgosForTabs);

// Accounts panel handles New Data distribution + Old Data viewing — allow accounts role
router.get('/donors-by-station', authenticateRole('admin', 'super_admin', 'accounts'), getDonorsByStation);
// SS reply inbox: list + one-click "put it in the station". No FRO picker —
// routing is station-based (see services/ssLeadService.js).
router.get('/ss-leads', authenticateRole('admin', 'super_admin'), listSsReplyLeads);
router.post('/ss-leads/ai-batch', authenticateRole('admin', 'super_admin'), aiScoreSsLeadsBatch);
router.post('/ss-leads/:id/ai', authenticateRole('admin', 'super_admin'), aiScoreSsLead);
router.post('/ss-leads/:id/add', authenticateRole('admin', 'super_admin'), addSsReplyLeadToStation);

// Leads Hub (WhatsApp + Meta + Email). Same handlers, source-aware stations;
// the /ss-leads routes stay for old clients.
router.get('/leads', authenticateRole('admin', 'super_admin'), listSsReplyLeads);
router.get('/leads/stats', authenticateRole('admin', 'super_admin'), ssLeadStats);
router.post('/leads/ai-batch', authenticateRole('admin', 'super_admin'), aiScoreSsLeadsBatch);
router.post('/leads/bulk-station', authenticateRole('admin', 'super_admin'), bulkAddSsReplyLeads);
router.post('/leads/:id/ai', authenticateRole('admin', 'super_admin'), aiScoreSsLead);
router.post('/leads/:id/add', authenticateRole('admin', 'super_admin'), addSsReplyLeadToStation);
router.get('/donors-by-ngo', authenticateRole('admin', 'super_admin', 'accounts'), getDonorsByNgo);
router.get('/new-data', authenticateRole('admin', 'super_admin', 'accounts'), getNewData);
router.post('/new-data/distribute', authenticateRole('admin', 'super_admin', 'accounts'), distributeNewData);
router.post('/new-data/cleanup', authenticateRole('admin', 'super_admin', 'accounts'), cleanupNewData);
router.post('/new-data/reset', authenticateRole('admin', 'super_admin', 'accounts'), resetFreshData);

// Non-connected fresh-data pull (NGO admin only)
router.get('/non-connected-fresh', authenticateRole('admin', 'super_admin'), getNonConnectedFresh);
router.post('/non-connected-fresh/delete', authenticateRole('admin', 'super_admin'), deleteNonConnectedFresh);

// Removing a wrongly-duplicated donor from a station (NGO admin only).
//
// Deliberately NOT widened to 'accounts' the way the donors-by-station read above
// (line 134) is. Accounts may look at a station's donors; clearing one is a
// destructive action on an FRO's work list, so it stays admin/super_admin.
router.post('/station-donors/delete', authenticateRole('admin', 'super_admin'), deleteStationDonors);

// Adding a single donor to an existing station from the station row's kebab.
// Same admin-only guard as the delete above (it writes a lead onto an FRO's
// work list), and it reuses the old-data upload's profile+assignment shape.
router.post('/stations/:station/add-donor', authenticateRole('admin', 'super_admin'), addStationDonor);

// Per-day FRO stats (calls / talk / break / skips) — also used by HR for warning letters on a selected FRO
router.get('/fro-daily-stats', authenticateRole('admin', 'super_admin', 'hr'), getFroDailyStats);

router.use(authenticateRole('admin', 'super_admin'));

// ─── Hide Old Donors ─────────────────────────────────────────────────────────
// Admin switch on the Station Management page. When ON, the field teams see
// only the new (FD-*) stations: the old station's donors, follow-ups and
// history are hidden from them. When OFF everything is visible again.
//
// Registered BELOW the admin-only wall on purpose - flipping it changes what
// every FRO in the system can work on.
router.get('/hide-old-donors', getHideOldDonors);
router.put('/hide-old-donors', setHideOldDonors);

// Optional daily time window on top of the switch: hide at HH:MM, show at
// HH:MM (IST). Boundaries win; the manual button still works in between.
router.get('/hide-old-donors/schedule', getHideOldDonorsSchedule);
router.put('/hide-old-donors/schedule', setHideOldDonorsSchedule);

router.get('/dashboard', getDashboard);
router.get('/dashboard/daily-target', getDailyTarget);
router.get('/dashboard/station-stats', getStationStats);

// NEW TL Dashboard APIs
router.get('/tl-dashboard', getTLDashboard);
router.get('/dashboard/donation-funnel', getDonationFunnel);
router.get('/dashboard/hourly-performance', getHourlyPerformance);
router.post('/fro/:id/pause', authenticateRole('admin', 'super_admin'), pauseFro);
router.post('/notify-fro', authenticateRole('admin', 'super_admin'), notifyFroHandler);
router.post('/fro/:id/resume', authenticateRole('admin', 'super_admin'), resumeFro);
router.get('/dashboard/top-performers', getTopPerformers);
router.get('/dashboard/bottom-performers', getBottomPerformers);

// Follow-up Management
router.get('/followups', getFollowups);
router.put('/followups/:assignmentId/reassign', reassignFollowup);
router.put('/followups/:assignmentId/date', updateFollowupDate);

// Assigned Data
router.get('/assigned-data', getAssignedData);

// The standalone Donors list page was removed from the NGO-admin panel, so the
// /donors list, its per-donor credit log and the mobile-number detail endpoint
// went with it. donors-by-fro, donors-by-station and the /donor-crm/donors/*
// family stay: StationManagement, the Dashboard and the shared DonorDetailModal
// all still call those.
router.put('/credit-logs/:logId/transfer', transferDonorCredit);
router.get('/donors-by-fro', getDonorsByFro);
router.get('/fro-workers', getFroWorkers);
router.get('/assignments', getAssignments);
router.get('/collections/fro-wise', getFroWiseCollection);
router.get('/fro-performance', getFroPerformance);
router.get('/fro/:id/summary', getFroSummary);
router.post('/achieved-target', setAchievedTarget);
router.get('/incentives', getIncentives);
router.post('/incentive', setIncentive);
router.get('/verification', getVerificationFroWise);
router.get('/accounts/pending', getAccountsPending);
router.post('/accounts/:logId/verify', verifyLeadDone);

router.post('/stations', createStationHandler);
router.post('/station-assignments', saveStationAssignment);
router.delete('/station-assignments/:id', removeStationAssignment);
router.put('/station-assignments/:id/reassign', reassignStationFro);
router.put('/stations/:station/update-ngos', updateStationNgos);
router.delete('/stations/:station', removeStationByName);
router.post('/stations/:station/transfer-data', transferStationData);
// High Tier: move a station's whole allotment into the High Tier bucket and
// split it across target stations in one shot. Admin-only (mutates allotments).
router.post('/stations/:station/high-tier-distribute', authenticateRole('admin', 'super_admin'), highTierDistribute);
router.post('/stations/:station/convert-to-high-tier', authenticateRole('admin', 'super_admin'), convertStationToHighTier);
// Live High Tier batches (grouped by source) and bringing a whole batch back to
// its source station. Read is admin-visible; restore mutates allotments.
router.get('/high-tier-batches', authenticateRole('admin', 'super_admin'), getHighTierBatches);
router.post('/high-tier-restore', authenticateRole('admin', 'super_admin'), highTierRestore);
// Re-point ONE target station's slice of a live batch to another station
// (wrong-station fix-up) without restoring the whole batch.
router.post('/high-tier-move', authenticateRole('admin', 'super_admin'), highTierMove);
router.get('/transfers', getTransferHistory);
router.get('/transfers/:id/donors', getTransferDonors);
router.post('/transfers/:id/return-early', returnTransferEarly);
// Permanent station-to-station lead transfer with category filters, history
// and one-click restore. Same-NGO only; no duplicate (donor, ngo, station).
router.get('/stations/:station/transfer-preview', previewStationTransfer);
router.post('/stations/:station/transfer-permanent', transferStationLeads);
router.get('/lead-transfers', listStationTransfers);
router.get('/lead-transfers/:id/donors', listStationTransferDonors);
router.post('/lead-transfers/:id/restore', restoreStationTransfer);
// Multiple source stations -> multiple target stations, equal split.
router.get('/station-transfers/preview', previewMultiStationTransfer);
router.post('/station-transfers/permanent', transferMultiStationLeads);
// AFLF/MANN donors who have no BOD assignment yet: preview by category and add
// them to a BSCT station (existing BFD/PS assignment is moved, not duplicated).
router.get('/unique-donors/preview', previewUniqueDonors);
router.post('/unique-donors/add', addUniqueDonorsToBsct);
router.get('/unique-donor-additions', listUniqueDonorAdditions);
router.post('/unique-donor-additions/:id/restore', restoreUniqueDonorAddition);

router.get('/data-overview', getDataOverview);

router.get('/alerts', getAlerts);
router.put('/alerts/:id/acknowledge', acknowledgeAlert);

router.get('/database-requests', getDataRequests);
router.put('/database-requests/:id/resolve', resolveDataRequest);

router.get('/suspense', listNgoSuspense);
router.put('/suspense/:id/link-donor', linkSuspenseToDonor);
router.put('/suspense/:id/no-match', markSuspenseUnmatched);
router.get('/suspense/search-donors', searchDonorsForSuspense);

// The Donor CRM page was removed from the NGO-admin panel. Its lead workflows
// (import/upload, assign, transfer, history, duplicates) and the follow-up
// create endpoint had that page as their only caller, so they go with it.
//
// The donor READ endpoints stay deliberately: DonorDetailModal is shared, not
// part of Donor CRM. Master search and SearchResults still open it, and it calls
// all four of these.
router.get('/donor-crm/donors/:id', getFullDonorDetail);
router.get('/donor-crm/donors/:id/receipts', getDonorReceipts);
router.get('/donor-crm/donors/:id/followups', getDonorFollowups);
router.get('/donor-crm/donors/:id/transactions', getDonorTransactions);

router.get('/master-search', masterSearch);
router.get('/call-analytics', getCallAnalytics);
router.get('/fro-hourly-performance', getFroHourlyPerformance);
router.get('/station-collection', getStationWiseCollection);
// No extra authenticateRole here: the router.use(authenticateRole('admin',
// 'super_admin')) gates above already, and this endpoint is deliberately gated the
// same as its sibling /station-collection so the two cannot disagree on who may read
// the same receipts.
router.get('/team-collection', getTeamWiseCollection);

router.post('/stations/seed', seedStations);
router.post('/stations/cleanup', cleanupOrphanedStations);
router.post('/stations/bulk-rename', bulkRenameStations);
router.get('/stations/rename-log', getStationRenameLog);
router.post('/stations/:station/upload-old-data', upload.single('file'), uploadOldDataForStation);
router.post('/old-data/upload', upload.single('file'), uploadOldData);

router.post('/restore-wrong-assignments', restoreWrongAssignments);

// ─── Temporary Data Access (admin-only permission layer) ─────────────────────
// Sits after router.use(authenticateRole('admin','super_admin')) above, so it
// inherits the admin-only guard — grants are NEVER self-service for FROs.
// Reads/writes temporary_data_assignments only; permanent station ownership
// (fro_station_assignments) is read but never modified from here.
// Always on (the TEMP_DATA_ACCESS_ENABLED flag was removed); authorization
// still fails closed on grant-lookup errors inside temporaryAccessService.
router.get('/temporary-access', listTemporaryAccess);
router.get('/temporary-access/validate', validateTemporaryAccess);
// Grant-modal candidate list. MUST precede /temporary-access/:id or the path
// would be captured as an id (see listFroCandidates).
router.get('/temporary-access/fro-candidates', listFroCandidates);
router.get('/temporary-access/:id', getTemporaryAccess);
router.post('/temporary-access', createTemporaryAccess);
router.post('/temporary-access/:id/extend', extendTemporaryAccess);
router.post('/temporary-access/:id/revoke', revokeTemporaryAccess);

// ─── WhatsApp → temporary-assignment automation (admin-only) ────────────────
router.get('/whatsapp-admin', getWhatsAppAdminOverview);
router.post('/whatsapp-admin/settings', saveWhatsAppAdminSettings);
router.post('/whatsapp-admin/numbers', addWhatsAppAdminNumber);
router.patch('/whatsapp-admin/numbers/:id', editWhatsAppAdminNumber);
router.delete('/whatsapp-admin/numbers/:id', deleteWhatsAppAdminNumber);
router.get('/whatsapp-admin/commands', listWhatsAppAdminCommands);
router.get('/whatsapp-admin/pending', listWhatsAppAdminPending);
router.get('/whatsapp-admin/sessions', listWhatsAppAdminSessions);
router.post('/whatsapp-admin/sessions', createWhatsAppAdminSession);
router.get('/whatsapp-admin/sessions/:id', getWhatsAppAdminSession);
router.get('/whatsapp-admin/sessions/:id/qr', getWhatsAppAdminQr);
router.post('/whatsapp-admin/sessions/:id/start', startWhatsAppAdminSession);
router.post('/whatsapp-admin/sessions/:id/disconnect', disconnectWhatsAppAdminSession);

// ─── Follow-up / Callback Loans (admin-only visibility window) ──────────────
// A station's open follow-up/callback leads are lent to another station's FRO
// for a bounded window. No ownership row is ever rewritten.
router.get('/followup-loans', listFollowUpLoans);
// Preview + FRO picker must precede /:id or they would be captured as an id.
router.get('/followup-loans/preview', previewFollowUpLoan);
router.get('/followup-loans/fro-candidates', listFollowUpLoanFroCandidates);
router.get('/followup-loans/:id', getFollowUpLoan);
router.post('/followup-loans', createFollowUpLoan);
router.post('/followup-loans/:id/extend', extendFollowUpLoan);
router.post('/followup-loans/:id/return', returnFollowUpLoan);
router.post('/followup-loans/:id/revoke', revokeFollowUpLoan);

// ─── Monthly Donor Allocation ──────────────────────────────────────────────
// Snapshot per (month, NGO) + exclusive routing to a chosen FRO. Donor
// ownership in fro_assignments is never rewritten; revert only flips the
// allocation status so the station FRO sees the donor again.
router.get('/monthly-donors/report', getMonthlyDonorReport);
// Station-level reactivation prediction + fair target-balanced workload plan.
router.get('/reactivation-master', getReactivationMaster);
router.get('/monthly-runs', listMonthlyRuns);
router.post('/monthly-runs', generateMonthlyRun);
router.get('/monthly-fros', listMonthlyFros);
router.get('/monthly-stations', listMonthlyStations);
router.get('/monthly-runs/:id', getMonthlyRun);
router.get('/monthly-runs/:id/summary', getMonthlySummary);
router.get('/monthly-runs/:id/donors', listMonthlyDonors);
router.post('/monthly-allocations', assignMonthlyDonors);
router.post('/monthly-allocations/revert', revertMonthlyAllocations);

export default router;
