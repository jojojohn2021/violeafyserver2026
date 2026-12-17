import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  Image as ImageIcon,
  Loader2,
  Lock,
  Megaphone,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Upload,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import {
  cancelWhatsAppCampaignApi,
  createWhatsAppCampaign,
  fetchWhatsAppCampaignDetail,
  fetchWhatsAppCampaigns,
  fetchWhatsAppCustomers,
  fetchWhatsAppLeads,
  fetchWhatsAppTemplates,
  saveWhatsAppTemplateMeta,
  syncWhatsAppTemplates,
  updateCustomerWhatsAppConsent,
  updateLeadWhatsAppConsent,
  uploadWhatsAppTemplateImage,
  validateWhatsAppRecipients,
  type RecipientValidationResponse,
} from '../utils/whatsappMarketingApi';
import type {
  WhatsAppMarketingCampaign,
  WhatsAppMarketingCustomerRow,
  WhatsAppMarketingLeadRow,
  WhatsAppMarketingMaskedConfig,
  WhatsAppMarketingRecipient,
  WhatsAppMarketingTemplateId,
  WhatsAppMarketingTemplateItem,
  WhatsAppRecipientSelectionInput,
  WhatsAppRecipientSourceType,
} from '../types';

const COMMON_TIMEZONES = [
  'Asia/Kolkata',
  'UTC',
  'Asia/Dubai',
  'Asia/Singapore',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Australia/Sydney',
];

function generateSubmissionKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `wa_sub_${crypto.randomUUID()}`;
  }
  return `wa_sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function getStatusBadgeClass(status: string): string {
  switch (status) {
    case 'completed':
    case 'read':
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
    case 'delivered':
    case 'sent':
      return 'bg-sky-100 text-sky-800 border-sky-200';
    case 'scheduled':
    case 'pending':
      return 'bg-indigo-100 text-indigo-800 border-indigo-200';
    case 'processing':
    case 'preparing':
    case 'retry_wait':
      return 'bg-amber-100 text-amber-800 border-amber-200';
    case 'partial_failed':
    case 'unknown':
    case 'skipped':
      return 'bg-orange-100 text-orange-800 border-orange-200';
    case 'cancelled':
      return 'bg-slate-200 text-slate-700 border-slate-300';
    case 'failed':
      return 'bg-rose-100 text-rose-800 border-rose-200';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200';
  }
}

export default function WhatsAppMarketingView() {
  const [activeTab, setActiveTab] = useState<'schedule' | 'setup'>('schedule');

  // Shared templates + masked config from GET /api/whatsapp/templates
  const [templates, setTemplates] = useState<WhatsAppMarketingTemplateItem[]>([]);
  const [maskedConfig, setMaskedConfig] = useState<WhatsAppMarketingMaskedConfig | null>(null);
  const [templatesLoading, setTemplatesLoading] = useState<boolean>(true);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Schedule tab — Left column: Separate Customers & Leads tabs
  const [recipientTab, setRecipientTab] = useState<'customers' | 'leads'>('customers');

  // Customers tab state (ALL records in `customers`)
  const [customers, setCustomers] = useState<WhatsAppMarketingCustomerRow[]>([]);
  const [custPage, setCustPage] = useState<number>(1);
  const [custLimit] = useState<number>(15);
  const [custTotal, setCustTotal] = useState<number>(0);
  const [custEligibleTotal, setCustEligibleTotal] = useState<number>(0);
  const [custTotalPages, setCustTotalPages] = useState<number>(1);
  const [custSearch, setCustSearch] = useState<string>('');
  const [eligibleOnly, setEligibleOnly] = useState<boolean>(false);
  const [custLoading, setCustLoading] = useState<boolean>(false);
  const [consentBusyId, setConsentBusyId] = useState<string | null>(null);
  const [selectedCustomers, setSelectedCustomers] = useState<Record<string, WhatsAppMarketingCustomerRow>>({});

  // Leads tab state (ONLY `leads` whose unique leadId is NOT in `customers`)
  const [leads, setLeads] = useState<WhatsAppMarketingLeadRow[]>([]);
  const [leadPage, setLeadPage] = useState<number>(1);
  const [leadLimit] = useState<number>(15);
  const [leadTotal, setLeadTotal] = useState<number>(0);
  const [leadEligibleTotal, setLeadEligibleTotal] = useState<number>(0);
  const [leadExcludedConvertedCount, setLeadExcludedConvertedCount] = useState<number>(0);
  const [leadTotalPages, setLeadTotalPages] = useState<number>(1);
  const [leadSearch, setLeadSearch] = useState<string>('');
  const [leadEligibleOnly, setLeadEligibleOnly] = useState<boolean>(false);
  const [leadLoading, setLeadLoading] = useState<boolean>(false);
  const [selectedLeads, setSelectedLeads] = useState<Record<string, WhatsAppMarketingLeadRow>>({});

  // Pre-flight validation result for confirmation modal
  const [validationResult, setValidationResult] = useState<RecipientValidationResponse | null>(null);
  const [validatingRecipients, setValidatingRecipients] = useState<boolean>(false);
  const [syncingWaba, setSyncingWaba] = useState<boolean>(false);
  const [inspectSourceFilter, setInspectSourceFilter] = useState<'' | WhatsAppRecipientSourceType>('');

  // Schedule tab — Right column: Form
  const [selectedTemplateId, setSelectedTemplateId] = useState<WhatsAppMarketingTemplateId>(
    'whatsappTemplate_Marketing_1'
  );
  const [dispatchMode, setDispatchMode] = useState<'now' | 'schedule'>('schedule');
  const [scheduleDate, setScheduleDate] = useState<string>(() => {
    const d = new Date(Date.now() + 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [scheduleTime, setScheduleTime] = useState<string>('10:00');
  const [timezone, setTimezone] = useState<string>('Asia/Kolkata');
  const [confirmModalOpen, setConfirmModalOpen] = useState<boolean>(false);
  const [formValidationError, setFormValidationError] = useState<string | null>(null);
  const [submittingCampaign, setSubmittingCampaign] = useState<boolean>(false);
  const [pendingIdempotencyKey, setPendingIdempotencyKey] = useState<string>(() => generateSubmissionKey());

  // Campaign History
  const [campaigns, setCampaigns] = useState<WhatsAppMarketingCampaign[]>([]);
  const [campPage, setCampPage] = useState<number>(1);
  const [campTotalPages, setCampTotalPages] = useState<number>(1);
  const [campLoading, setCampLoading] = useState<boolean>(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  // Campaign Details & Recipient Results Modal
  const [inspectCampaign, setInspectCampaign] = useState<WhatsAppMarketingCampaign | null>(null);
  const [inspectRecipients, setInspectRecipients] = useState<WhatsAppMarketingRecipient[]>([]);
  const [inspectPage, setInspectPage] = useState<number>(1);
  const [inspectTotalPages, setInspectTotalPages] = useState<number>(1);
  const [inspectLoading, setInspectLoading] = useState<boolean>(false);

  // Setup tab state
  const [metaDrafts, setMetaDrafts] = useState<
    Record<
      string,
      {
        metaTemplateName: string;
        languageCode: string;
        supportsImageHeader: boolean;
        bodyParameterKeysText: string;
      }
    >
  >({});
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  const [uploadFeedback, setUploadFeedback] = useState<
    Record<string, { type: 'success' | 'error'; text: string }>
  >({});
  const [savingMetaId, setSavingMetaId] = useState<string | null>(null);

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 5000);
  }, []);

  const loadTemplates = useCallback(async () => {
    setTemplatesLoading(true);
    setGlobalError(null);
    try {
      const data = await fetchWhatsAppTemplates();
      const list: WhatsAppMarketingTemplateItem[] = data.templates || [];
      setTemplates(list);
      setMaskedConfig(data.maskedConfig || null);
      const nextDrafts: Record<
        string,
        {
          metaTemplateName: string;
          languageCode: string;
          supportsImageHeader: boolean;
          bodyParameterKeysText: string;
        }
      > = {};
      for (const t of list) {
        nextDrafts[t.id] = {
          metaTemplateName: t.metaTemplateName || '',
          languageCode: t.languageCode || 'en',
          supportsImageHeader: t.supportsImageHeader !== false,
          bodyParameterKeysText: Array.isArray(t.bodyParameterKeys) ? t.bodyParameterKeys.join(', ') : '',
        };
      }
      setMetaDrafts(nextDrafts);
    } catch (err: any) {
      setGlobalError(err?.message || 'Unable to load WhatsApp Marketing configuration.');
    } finally {
      setTemplatesLoading(false);
    }
  }, []);

  const loadCustomers = useCallback(async () => {
    setCustLoading(true);
    try {
      const data = await fetchWhatsAppCustomers({
        page: custPage,
        limit: custLimit,
        search: custSearch,
        eligibleOnly,
      });
      setCustomers(data.items || []);
      setCustTotal(Number(data.total || 0));
      setCustEligibleTotal(Number(data.eligibleTotal || 0));
      setCustTotalPages(Number(data.totalPages || 1));
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to fetch customers.');
    } finally {
      setCustLoading(false);
    }
  }, [custPage, custLimit, custSearch, eligibleOnly, showToast]);

  const loadLeads = useCallback(async () => {
    setLeadLoading(true);
    try {
      const data = await fetchWhatsAppLeads({
        page: leadPage,
        limit: leadLimit,
        search: leadSearch,
        eligibleOnly: leadEligibleOnly,
      });
      setLeads(data.items || []);
      setLeadTotal(Number(data.total || 0));
      setLeadEligibleTotal(Number(data.eligibleTotal || 0));
      setLeadExcludedConvertedCount(Number(data.excludedConvertedCount || 0));
      setLeadTotalPages(Number(data.totalPages || 1));
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to fetch leads.');
    } finally {
      setLeadLoading(false);
    }
  }, [leadPage, leadLimit, leadSearch, leadEligibleOnly, showToast]);

  const loadCampaigns = useCallback(async () => {
    setCampLoading(true);
    try {
      const data = await fetchWhatsAppCampaigns(campPage, 10);
      setCampaigns(data.items || []);
      setCampTotalPages(Number(data.totalPages || 1));
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to fetch campaign history.');
    } finally {
      setCampLoading(false);
    }
  }, [campPage, showToast]);

  const loadCampaignDetail = useCallback(
    async (campaignId: string, pageNum = 1, sourceFilter: '' | WhatsAppRecipientSourceType = '') => {
      setInspectLoading(true);
      try {
        const data = await fetchWhatsAppCampaignDetail(campaignId, pageNum, 25, sourceFilter);
        setInspectCampaign(data.campaign);
        setInspectRecipients(data.recipients || []);
        setInspectPage(Number(data.page || 1));
        setInspectTotalPages(Number(data.totalPages || 1));
      } catch (err: any) {
        showToast('error', err?.message || 'Failed to load recipient results.');
      } finally {
        setInspectLoading(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    loadTemplates();
  }, [loadTemplates]);

  useEffect(() => {
    if (activeTab === 'schedule') {
      loadCustomers();
    }
  }, [activeTab, loadCustomers]);

  useEffect(() => {
    if (activeTab === 'schedule') {
      loadLeads();
    }
  }, [activeTab, loadLeads]);

  useEffect(() => {
    if (activeTab === 'schedule') {
      loadCampaigns();
    }
  }, [activeTab, loadCampaigns]);

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) || null,
    [templates, selectedTemplateId]
  );

  const selectedList = useMemo(() => Object.values(selectedCustomers), [selectedCustomers]);
  const selectedLeadList = useMemo(() => Object.values(selectedLeads), [selectedLeads]);
  const selectedCustomerCount = selectedList.length;
  const selectedLeadCount = selectedLeadList.length;

  const selectedNormalizedPhoneSet = useMemo(() => {
    const phones = new Set<string>();
    for (const c of selectedList) {
      if (c.normalizedPhone) phones.add(c.normalizedPhone);
    }
    for (const l of selectedLeadList) {
      if (l.normalizedPhone) phones.add(l.normalizedPhone);
    }
    return phones;
  }, [selectedList, selectedLeadList]);

  const selectedCount = selectedNormalizedPhoneSet.size || selectedCustomerCount + selectedLeadCount;

  const allSelectedRecipientInputs = useMemo<WhatsAppRecipientSelectionInput[]>(() => {
    return [
      ...selectedList.map((c) => ({ sourceType: 'customer' as const, sourceId: c.id })),
      ...selectedLeadList.map((l) => ({ sourceType: 'lead' as const, sourceId: l.id })),
    ];
  }, [selectedList, selectedLeadList]);

  const eligibleOnCurrentPage = useMemo(
    () => customers.filter((c) => c.eligible),
    [customers]
  );

  const eligibleLeadsOnCurrentPage = useMemo(
    () => leads.filter((l) => l.eligible),
    [leads]
  );

  const allEligibleOnPageSelected = useMemo(() => {
    if (eligibleOnCurrentPage.length === 0) return false;
    return eligibleOnCurrentPage.every((c) => Boolean(selectedCustomers[c.id]));
  }, [eligibleOnCurrentPage, selectedCustomers]);

  const allEligibleLeadsOnPageSelected = useMemo(() => {
    if (eligibleLeadsOnCurrentPage.length === 0) return false;
    return eligibleLeadsOnCurrentPage.every((l) => Boolean(selectedLeads[l.id]));
  }, [eligibleLeadsOnCurrentPage, selectedLeads]);

  const toggleSelectCustomer = (row: WhatsAppMarketingCustomerRow) => {
    if (!row.eligible) return;
    setSelectedCustomers((prev) => {
      const next = { ...prev };
      if (next[row.id]) {
        delete next[row.id];
      } else {
        next[row.id] = row;
      }
      return next;
    });
  };

  const toggleSelectLead = (row: WhatsAppMarketingLeadRow) => {
    if (!row.eligible) return;
    setSelectedLeads((prev) => {
      const next = { ...prev };
      if (next[row.id]) {
        delete next[row.id];
      } else {
        next[row.id] = row;
      }
      return next;
    });
  };

  const handleToggleSelectAllOnPage = () => {
    setSelectedCustomers((prev) => {
      const next = { ...prev };
      if (allEligibleOnPageSelected) {
        for (const c of eligibleOnCurrentPage) {
          delete next[c.id];
        }
      } else {
        for (const c of eligibleOnCurrentPage) {
          next[c.id] = c;
        }
      }
      return next;
    });
  };

  const handleToggleSelectAllLeadsOnPage = () => {
    setSelectedLeads((prev) => {
      const next = { ...prev };
      if (allEligibleLeadsOnPageSelected) {
        for (const l of eligibleLeadsOnCurrentPage) {
          delete next[l.id];
        }
      } else {
        for (const l of eligibleLeadsOnCurrentPage) {
          next[l.id] = l;
        }
      }
      return next;
    });
  };

  const handleToggleConsent = async (row: WhatsAppMarketingCustomerRow, nextOptIn: boolean) => {
    setConsentBusyId(`customer:${row.id}`);
    try {
      await updateCustomerWhatsAppConsent(row.id, nextOptIn);
      if (!nextOptIn) {
        setSelectedCustomers((prev) => {
          const next = { ...prev };
          delete next[row.id];
          return next;
        });
      }
      await loadCustomers();
      showToast(
        'success',
        `Recorded WhatsApp marketing ${nextOptIn ? 'opt-in' : 'opt-out'} for customer ${row.name}.`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Consent update failed.');
    } finally {
      setConsentBusyId(null);
    }
  };

  const handleToggleLeadConsent = async (row: WhatsAppMarketingLeadRow, nextOptIn: boolean) => {
    setConsentBusyId(`lead:${row.id}`);
    try {
      await updateLeadWhatsAppConsent(row.id, nextOptIn);
      if (!nextOptIn) {
        setSelectedLeads((prev) => {
          const next = { ...prev };
          delete next[row.id];
          return next;
        });
      }
      await loadLeads();
      showToast(
        'success',
        `Recorded WhatsApp marketing ${nextOptIn ? 'opt-in' : 'opt-out'} for lead ${row.name}.`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Lead consent update failed.');
    } finally {
      setConsentBusyId(null);
    }
  };

  const handleOpenConfirm = async () => {
    setFormValidationError(null);
    if (allSelectedRecipientInputs.length === 0) {
      const msg = 'Select at least one eligible opted-in customer or lead.';
      setFormValidationError(msg);
      showToast('error', msg);
      return;
    }
    if (!selectedTemplate) {
      const msg = 'Select a marketing template.';
      setFormValidationError(msg);
      showToast('error', msg);
      return;
    }
    if (!selectedTemplate.configuredForMeta) {
      const msg = `Template "${selectedTemplate.id}" is missing a Meta-approved template name. Configure and save it in the Setup tab first.`;
      setFormValidationError(msg);
      showToast('error', msg);
      return;
    }
    if (selectedTemplate.supportsImageHeader && !selectedTemplate.imageUrl) {
      const msg = `Template "${selectedTemplate.id}" requires a header image. Upload an image in the Setup tab (or uncheck "Image Header") first.`;
      setFormValidationError(msg);
      showToast('error', msg);
      return;
    }
    if (dispatchMode === 'schedule' && (!scheduleDate || !scheduleTime)) {
      const msg = 'Select both date and time for scheduled sending.';
      setFormValidationError(msg);
      showToast('error', msg);
      return;
    }
    setValidatingRecipients(true);
    try {
      const validated = await validateWhatsAppRecipients(allSelectedRecipientInputs);
      setValidationResult(validated);
      if (validated.uniqueEligibleCount === 0) {
        const msg = 'No selected recipients passed server-side eligibility checks.';
        setFormValidationError(msg);
        showToast('error', msg);
        return;
      }
      setPendingIdempotencyKey(generateSubmissionKey());
      setConfirmModalOpen(true);
    } catch (err: any) {
      const msg = err?.message || 'Recipient validation failed.';
      setFormValidationError(msg);
      showToast('error', msg);
    } finally {
      setValidatingRecipients(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (submittingCampaign) return;
    setSubmittingCampaign(true);
    try {
      const data = await createWhatsAppCampaign({
        mode: dispatchMode,
        template: selectedTemplateId,
        recipients: allSelectedRecipientInputs,
        scheduledDate: dispatchMode === 'schedule' ? scheduleDate : undefined,
        scheduledTime: dispatchMode === 'schedule' ? scheduleTime : undefined,
        timezone,
        idempotencyKey: pendingIdempotencyKey,
      });

      setConfirmModalOpen(false);
      setValidationResult(null);
      setSelectedCustomers({});
      setSelectedLeads({});
      setPendingIdempotencyKey(generateSubmissionKey());
      await loadCampaigns();
      showToast(
        'success',
        data.deduplicated
          ? `Duplicate submission prevented — campaign ${data.campaign.id} already exists.`
          : `Campaign ${data.campaign.id} ${dispatchMode === 'now' ? 'queued for immediate dispatch' : 'scheduled'} for ${data.campaign.totalCustomers} unique recipient(s).`
      );
    } catch (err: any) {
      showToast('error', err?.message || 'Campaign submission failed.');
    } finally {
      setSubmittingCampaign(false);
    }
  };

  const handleCancelCampaign = async (campaignId: string) => {
    setCancellingId(campaignId);
    try {
      await cancelWhatsAppCampaignApi(campaignId);
      await loadCampaigns();
      if (inspectCampaign?.id === campaignId) {
        await loadCampaignDetail(campaignId, inspectPage);
      }
      showToast('success', `Cancelled unsent recipients for campaign ${campaignId}.`);
    } catch (err: any) {
      showToast('error', err?.message || 'Cancellation failed.');
    } finally {
      setCancellingId(null);
    }
  };

  // Setup tab: upload with live progress % (server-first, direct Firebase Storage fallback on static hosting)
  const handleUploadTemplateImage = async (templateId: WhatsAppMarketingTemplateId, file: File | null) => {
    if (!file) return;
    if (!['image/jpeg', 'image/png'].includes(file.type)) {
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: { type: 'error', text: 'Only JPEG and PNG files up to 5 MB are accepted.' },
      }));
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: { type: 'error', text: 'File exceeds maximum allowed size of 5 MB.' },
      }));
      return;
    }

    setUploadProgress((prev) => ({ ...prev, [templateId]: 1 }));
    setUploadFeedback((prev) => {
      const next = { ...prev };
      delete next[templateId];
      return next;
    });

    try {
      const responseData = await uploadWhatsAppTemplateImage(
        templateId,
        file,
        (pct) => setUploadProgress((prev) => ({ ...prev, [templateId]: pct }))
      );

      setUploadProgress((prev) => ({ ...prev, [templateId]: 100 }));
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: {
          type: 'success',
          text: `Saved to ${responseData.imageField} (${responseData.imageStoragePath})`,
        },
      }));
      await loadTemplates();
    } catch (err: any) {
      setUploadProgress((prev) => {
        const next = { ...prev };
        delete next[templateId];
        return next;
      });
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: { type: 'error', text: err?.message || 'Upload failed.' },
      }));
    }
  };

  const handleSaveTemplateMeta = async (templateId: WhatsAppMarketingTemplateId) => {
    const draft = metaDrafts[templateId];
    if (!draft) return;
    setSavingMetaId(templateId);
    try {
      const parsedBodyKeys = draft.bodyParameterKeysText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await saveWhatsAppTemplateMeta({
        templateId,
        metaTemplateName: draft.metaTemplateName.trim(),
        languageCode: draft.languageCode.trim() || 'en',
        supportsImageHeader: draft.supportsImageHeader,
        bodyParameterKeys: parsedBodyKeys,
      });
      await loadTemplates();
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: { type: 'success', text: 'Template Meta mapping saved.' },
      }));
    } catch (err: any) {
      setUploadFeedback((prev) => ({
        ...prev,
        [templateId]: { type: 'error', text: err?.message || 'Save failed.' },
      }));
    } finally {
      setSavingMetaId(null);
    }
  };

  const handleSyncWabaTemplates = async () => {
    setSyncingWaba(true);
    try {
      const res = await syncWhatsAppTemplates();
      showToast('success', `Synced ${res.syncedCount} WABA templates from Meta Graph ${res.graphApiVersion}.`);
      await loadTemplates();
    } catch (err: any) {
      showToast('error', err?.message || 'Failed to sync WABA templates.');
    } finally {
      setSyncingWaba(false);
    }
  };

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-[1600px] mx-auto text-slate-900" id="whatsapp-marketing-view">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-gradient-to-r from-emerald-800 via-green-900 to-emerald-950 p-6 rounded-2xl text-white shadow-lg border border-green-700/50">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-emerald-500/20 rounded-xl border border-emerald-400/30 text-emerald-300">
            <Megaphone className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight !text-white">WhatsApp Marketing</h1>
            <p className="text-xs text-green-100/90 mt-0.5">
              Administrator-only template campaign scheduler, explicit opt-in verification &amp; Meta Cloud API setup.
            </p>
          </div>
        </div>

        {/* Exact Two Tabs: Schedule and Setup */}
        <div className="inline-flex bg-emerald-950/70 p-1 rounded-xl border border-emerald-400/30 gap-1">
          <button
            type="button"
            id="wa-mkt-tab-schedule"
            onClick={() => setActiveTab('schedule')}
            className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'schedule'
                ? 'bg-white !text-emerald-950 shadow-sm'
                : 'bg-emerald-900/60 !text-white hover:bg-emerald-800'
            }`}
          >
            <Calendar className="w-3.5 h-3.5" />
            <span>Schedule</span>
          </button>
          <button
            type="button"
            id="wa-mkt-tab-setup"
            onClick={() => setActiveTab('setup')}
            className={`px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'setup'
                ? 'bg-white !text-emerald-950 shadow-sm'
                : 'bg-emerald-900/60 !text-white hover:bg-emerald-800'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            <span>Setup</span>
          </button>
        </div>
      </div>

      {/* Toast & Error Alerts (fixed floating so always visible even when scrolled down) */}
      {toast && (
        <div
          role="status"
          className={`fixed top-5 right-5 z-[60] max-w-md p-3.5 rounded-xl border shadow-2xl text-xs font-semibold flex items-center justify-between gap-3 ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-rose-50 border-rose-300 text-rose-950'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span>{toast.text}</span>
          </div>
          <button type="button" onClick={() => setToast(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {globalError && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center justify-between">
          <span>{globalError}</span>
          <button
            type="button"
            onClick={loadTemplates}
            className="px-3 py-1 rounded-lg bg-rose-100 hover:bg-rose-200 text-rose-900 font-bold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* =====================================================================
          TAB 1: SCHEDULE
         ===================================================================== */}
      {activeTab === 'schedule' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* LEFT COLUMN: Separate Customers & Leads Recipient Tabs */}
            <div className="lg:col-span-7 bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
              {/* Recipient Group Tabs: Customers vs Leads */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div className="inline-flex rounded-xl bg-slate-100 p-1 gap-1" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recipientTab === 'customers'}
                    onClick={() => setRecipientTab('customers')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                      recipientTab === 'customers'
                        ? 'bg-emerald-700 !text-white shadow-xs'
                        : 'text-slate-700 hover:bg-white'
                    }`}
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Customers ({custTotal})</span>
                    {selectedCustomerCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-[10px] font-black">
                        {selectedCustomerCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={recipientTab === 'leads'}
                    onClick={() => setRecipientTab('leads')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                      recipientTab === 'leads'
                        ? 'bg-indigo-700 !text-white shadow-xs'
                        : 'text-slate-700 hover:bg-white'
                    }`}
                  >
                    <Users className="w-3.5 h-3.5" />
                    <span>Leads ({leadTotal})</span>
                    {selectedLeadCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-[10px] font-black">
                        {selectedLeadCount}
                      </span>
                    )}
                  </button>
                </div>

                {/* Combined Unique Recipient Summary */}
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-900 font-bold">
                    Unique Selected: {selectedCount}
                  </span>
                  <span className="px-2 py-1 rounded-full bg-slate-100 text-slate-700 font-semibold">
                    Customers: {selectedCustomerCount} • Leads: {selectedLeadCount}
                  </span>
                  {(selectedCustomerCount > 0 || selectedLeadCount > 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCustomers({});
                        setSelectedLeads({});
                      }}
                      className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold cursor-pointer"
                    >
                      Clear All
                    </button>
                  )}
                </div>
              </div>

              {recipientTab === 'customers' ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] text-slate-500">
                      All records in <code className="font-mono">customers</code> • Eligible opted-in:{' '}
                      <strong>{custEligibleTotal}</strong> / {custTotal}
                    </p>
                    <button
                      type="button"
                      onClick={handleToggleSelectAllOnPage}
                      disabled={eligibleOnCurrentPage.length === 0}
                      className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold disabled:opacity-40 cursor-pointer"
                    >
                      {allEligibleOnPageSelected
                        ? `Deselect Page (${eligibleOnCurrentPage.length})`
                        : `Select All on Page (${eligibleOnCurrentPage.length})`}
                    </button>
                  </div>

                  {/* Customer Search & Filter */}
                  <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={custSearch}
                        onChange={(e) => {
                          setCustSearch(e.target.value);
                          setCustPage(1);
                        }}
                        placeholder="Search customer name, ID, or mobileNumberpluscode..."
                        className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer select-none px-2">
                      <input
                        type="checkbox"
                        checked={eligibleOnly}
                        onChange={(e) => {
                          setEligibleOnly(e.target.checked);
                          setCustPage(1);
                        }}
                        className="rounded accent-emerald-600"
                      />
                      <span>Eligible Only</span>
                    </label>
                  </div>

                  {/* Customer Table */}
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-500">
                          <th className="py-2.5 px-3 w-10">
                            <input
                              type="checkbox"
                              checked={allEligibleOnPageSelected}
                              disabled={eligibleOnCurrentPage.length === 0}
                              onChange={handleToggleSelectAllOnPage}
                              title="Select / Deselect all eligible customers on this page"
                              className="rounded accent-emerald-600 cursor-pointer"
                            />
                          </th>
                          <th className="py-2.5 px-3">Customer</th>
                          <th className="py-2.5 px-3">Phone</th>
                          <th className="py-2.5 px-3">WhatsApp Opt-In Consent</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {custLoading ? (
                          <tr>
                            <td colSpan={4} className="py-10 text-center text-slate-400">
                              <Loader2 className="w-5 h-5 animate-spin mx-auto mb-1 text-emerald-600" />
                              Loading customers...
                            </td>
                          </tr>
                        ) : customers.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="py-10 text-center text-slate-400">
                              No matching customers found.
                            </td>
                          </tr>
                        ) : (
                          customers.map((row) => {
                            const checked = Boolean(selectedCustomers[row.id]);
                            const dupSelectedInLeads =
                              !checked &&
                              Boolean(row.normalizedPhone) &&
                              selectedLeadList.some((l) => l.normalizedPhone === row.normalizedPhone);
                            return (
                              <tr
                                key={row.id}
                                className={`${checked ? 'bg-emerald-50/50' : 'hover:bg-slate-50'} ${
                                  !row.eligible ? 'opacity-80' : ''
                                }`}
                              >
                                <td className="py-2.5 px-3">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={!row.eligible}
                                    onChange={() => toggleSelectCustomer(row)}
                                    title={row.ineligibleReason || 'Select customer'}
                                    className="rounded accent-emerald-600 disabled:cursor-not-allowed cursor-pointer"
                                  />
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold text-slate-900">{row.name}</div>
                                  <div className="text-[10px] text-slate-400 font-mono">{row.id}</div>
                                  {dupSelectedInLeads && (
                                    <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-bold">
                                      Phone already selected in Leads
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 font-mono text-slate-700">
                                  <div>{row.mobileNumberpluscode || '—'}</div>
                                  {!row.phoneValid && (
                                    <div className="text-[10px] text-rose-600 font-sans">
                                      {row.phoneError || 'Invalid phone'}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="flex items-center justify-between gap-2">
                                    {row.suppressed ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                        Suppressed (STOP)
                                      </span>
                                    ) : row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                        Opted In
                                      </span>
                                    ) : row.whatsappMarketingOptOut ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                        Opted Out
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                                        No Consent
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      disabled={consentBusyId === `customer:${row.id}`}
                                      onClick={() =>
                                        handleToggleConsent(
                                          row,
                                          !(row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut && !row.suppressed)
                                        )
                                      }
                                      className="px-2 py-0.5 rounded border border-slate-200 hover:bg-slate-100 text-[10px] font-bold text-slate-700 cursor-pointer"
                                    >
                                      {consentBusyId === `customer:${row.id}`
                                        ? '...'
                                        : row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut && !row.suppressed
                                        ? 'Revoke'
                                        : 'Record Opt-In'}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Customer Pagination */}
                  <div className="flex items-center justify-between text-xs text-slate-600 pt-1">
                    <span>
                      Page <strong>{custPage}</strong> of <strong>{custTotalPages}</strong> ({custTotal} customers)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={custPage <= 1}
                        onClick={() => setCustPage((p) => Math.max(1, p - 1))}
                        className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={custPage >= custTotalPages}
                        onClick={() => setCustPage((p) => Math.min(custTotalPages, p + 1))}
                        className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] text-slate-500">
                      Leads whose <code className="font-mono">leadId</code> is <strong>not</strong> in{' '}
                      <code className="font-mono">customers</code> ({leadExcludedConvertedCount} converted excluded) •
                      Eligible opted-in: <strong>{leadEligibleTotal}</strong> / {leadTotal}
                    </p>
                    <button
                      type="button"
                      onClick={handleToggleSelectAllLeadsOnPage}
                      disabled={eligibleLeadsOnCurrentPage.length === 0}
                      className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold disabled:opacity-40 cursor-pointer"
                    >
                      {allEligibleLeadsOnPageSelected
                        ? `Deselect Page (${eligibleLeadsOnCurrentPage.length})`
                        : `Select All on Page (${eligibleLeadsOnCurrentPage.length})`}
                    </button>
                  </div>

                  {/* Lead Search & Filter */}
                  <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={leadSearch}
                        onChange={(e) => {
                          setLeadSearch(e.target.value);
                          setLeadPage(1);
                        }}
                        placeholder="Search lead name, leadId, or phone..."
                        className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer select-none px-2">
                      <input
                        type="checkbox"
                        checked={leadEligibleOnly}
                        onChange={(e) => {
                          setLeadEligibleOnly(e.target.checked);
                          setLeadPage(1);
                        }}
                        className="rounded accent-indigo-600"
                      />
                      <span>Eligible Only</span>
                    </label>
                  </div>

                  {/* Leads Table */}
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-500">
                          <th className="py-2.5 px-3 w-10">
                            <input
                              type="checkbox"
                              checked={allEligibleLeadsOnPageSelected}
                              disabled={eligibleLeadsOnCurrentPage.length === 0}
                              onChange={handleToggleSelectAllLeadsOnPage}
                              title="Select / Deselect all eligible leads on this page"
                              className="rounded accent-indigo-600 cursor-pointer"
                            />
                          </th>
                          <th className="py-2.5 px-3">Lead</th>
                          <th className="py-2.5 px-3">Phone</th>
                          <th className="py-2.5 px-3">WhatsApp Opt-In Consent</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {leadLoading ? (
                          <tr>
                            <td colSpan={4} className="py-10 text-center text-slate-400">
                              <Loader2 className="w-5 h-5 animate-spin mx-auto mb-1 text-indigo-600" />
                              Loading leads...
                            </td>
                          </tr>
                        ) : leads.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="py-10 text-center text-slate-400">
                              No unconverted leads found.
                            </td>
                          </tr>
                        ) : (
                          leads.map((row) => {
                            const checked = Boolean(selectedLeads[row.id]);
                            const dupSelectedInCustomers =
                              !checked &&
                              Boolean(row.normalizedPhone) &&
                              selectedList.some((c) => c.normalizedPhone === row.normalizedPhone);
                            return (
                              <tr
                                key={row.id}
                                className={`${checked ? 'bg-indigo-50/50' : 'hover:bg-slate-50'} ${
                                  !row.eligible ? 'opacity-80' : ''
                                }`}
                              >
                                <td className="py-2.5 px-3">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={!row.eligible}
                                    onChange={() => toggleSelectLead(row)}
                                    title={row.ineligibleReason || 'Select lead'}
                                    className="rounded accent-indigo-600 disabled:cursor-not-allowed cursor-pointer"
                                  />
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold text-slate-900">{row.name}</div>
                                  <div className="text-[10px] text-slate-400 font-mono">
                                    {row.leadId} {row.status ? `• ${row.status}` : ''}
                                  </div>
                                  {dupSelectedInCustomers && (
                                    <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-bold">
                                      Phone already selected in Customers
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 font-mono text-slate-700">
                                  <div>{row.mobileNumberpluscode || '—'}</div>
                                  {!row.normalizedPhone && (
                                    <div className="text-[10px] text-rose-600 font-sans">
                                      {row.ineligibleReason || 'Invalid phone'}
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="flex items-center justify-between gap-2">
                                    {row.suppressed ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                        Suppressed (STOP)
                                      </span>
                                    ) : row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                        Opted In
                                      </span>
                                    ) : row.whatsappMarketingOptOut ? (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                        Opted Out
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                                        No Consent
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      disabled={consentBusyId === `lead:${row.id}`}
                                      onClick={() =>
                                        handleToggleLeadConsent(
                                          row,
                                          !(row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut && !row.suppressed)
                                        )
                                      }
                                      className="px-2 py-0.5 rounded border border-slate-200 hover:bg-slate-100 text-[10px] font-bold text-slate-700 cursor-pointer"
                                    >
                                      {consentBusyId === `lead:${row.id}`
                                        ? '...'
                                        : row.whatsappMarketingOptIn && !row.whatsappMarketingOptOut && !row.suppressed
                                        ? 'Revoke'
                                        : 'Record Opt-In'}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Leads Pagination */}
                  <div className="flex items-center justify-between text-xs text-slate-600 pt-1">
                    <span>
                      Page <strong>{leadPage}</strong> of <strong>{leadTotalPages}</strong> ({leadTotal} unconverted leads)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={leadPage <= 1}
                        onClick={() => setLeadPage((p) => Math.max(1, p - 1))}
                        className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={leadPage >= leadTotalPages}
                        onClick={() => setLeadPage((p) => Math.min(leadTotalPages, p + 1))}
                        className="p-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* RIGHT COLUMN: Template Selection, Preview & Dispatch Scheduler */}
            <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-5">
              <h2 className="text-sm font-black uppercase tracking-wider text-slate-900 flex items-center gap-2">
                <Send className="w-4 h-4 text-emerald-700" />
                <span>Campaign Template &amp; Schedule</span>
              </h2>

              {/* Single-select Template Dropdown (13 exact identifiers) */}
              <div className="space-y-1.5">
                <label className="block text-[11px] font-bold uppercase text-slate-600">
                  Marketing Template (13 Allowed Identifiers)
                </label>
                <select
                  id="wa-mkt-template-select"
                  value={selectedTemplateId}
                  onChange={(e) => setSelectedTemplateId(e.target.value as WhatsAppMarketingTemplateId)}
                  className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-900"
                >
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.id} {t.metaTemplateName ? `(${t.metaTemplateName})` : '(Not mapped)'}
                    </option>
                  ))}
                </select>
                {selectedTemplate && (
                  <div className="text-[11px] text-slate-500 flex items-center justify-between pt-0.5">
                    <span>
                      Meta Name:{' '}
                      <code className="font-mono font-bold text-slate-800">
                        {selectedTemplate.metaTemplateName || 'Unconfigured'}
                      </code>{' '}
                      • Lang: <code>{selectedTemplate.languageCode}</code>
                    </span>
                    {!selectedTemplate.configuredForMeta && (
                      <button
                        type="button"
                        onClick={() => setActiveTab('setup')}
                        className="text-amber-700 font-bold underline cursor-pointer"
                      >
                        Configure in Setup
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Template Image Preview */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                <div className="text-[10px] font-bold uppercase text-slate-500 flex items-center gap-1.5">
                  <ImageIcon className="w-3.5 h-3.5" />
                  <span>Template Header Image Preview</span>
                </div>
                {selectedTemplate?.imageUrl ? (
                  <img
                    src={selectedTemplate.imageUrl}
                    alt={selectedTemplate.id}
                    className="w-full h-44 object-contain rounded-lg bg-white border border-slate-200"
                  />
                ) : (
                  <div className="w-full h-36 rounded-lg border border-dashed border-slate-300 bg-white flex flex-col items-center justify-center text-slate-400 text-xs">
                    <ImageIcon className="w-7 h-7 mb-1 opacity-50" />
                    <span>No image uploaded for this template yet</span>
                  </div>
                )}
              </div>

              {/* Send Now vs Schedule Later */}
              <div className="space-y-3">
                <label className="block text-[11px] font-bold uppercase text-slate-600">
                  Dispatch Timing
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setDispatchMode('now')}
                    className={`py-2.5 px-3 rounded-xl border text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer ${
                      dispatchMode === 'now'
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Send Now</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDispatchMode('schedule')}
                    className={`py-2.5 px-3 rounded-xl border text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer ${
                      dispatchMode === 'schedule'
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>Schedule Later</span>
                  </button>
                </div>

                {dispatchMode === 'schedule' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                        Date
                      </label>
                      <input
                        type="date"
                        value={scheduleDate}
                        onChange={(e) => setScheduleDate(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-semibold"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                        Time
                      </label>
                      <input
                        type="time"
                        value={scheduleTime}
                        onChange={(e) => setScheduleTime(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-semibold"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-500 mb-1">
                    Timezone (Stored as UTC Timestamp)
                  </label>
                  <select
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white text-xs font-semibold"
                  >
                    {COMMON_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {formValidationError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-xs font-semibold space-y-2"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <span>{formValidationError}</span>
                  </div>
                  {selectedTemplate && (!selectedTemplate.configuredForMeta || (selectedTemplate.supportsImageHeader && !selectedTemplate.imageUrl)) && (
                    <button
                      type="button"
                      onClick={() => {
                        setFormValidationError(null);
                        setActiveTab('setup');
                      }}
                      className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold cursor-pointer"
                    >
                      Open Setup Tab to Configure Template
                    </button>
                  )}
                </div>
              )}

              <button
                type="button"
                disabled={submittingCampaign || validatingRecipients || selectedCount === 0}
                onClick={handleOpenConfirm}
                className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black uppercase tracking-wider shadow-sm disabled:opacity-40 cursor-pointer flex items-center justify-center gap-2"
              >
                {validatingRecipients ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                <span>
                  {validatingRecipients
                    ? 'Validating Recipients...'
                    : dispatchMode === 'now'
                      ? `Review & Send Now (${selectedCount} Unique)`
                      : `Review & Schedule Campaign (${selectedCount} Unique)`}
                </span>
              </button>
            </div>
          </div>

          {/* BELOW THE FORM: Campaign History */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-black uppercase tracking-wider text-slate-900">
                Campaign History (whatsappCampaigns)
              </h2>
              <button
                type="button"
                onClick={loadCampaigns}
                className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${campLoading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-black uppercase tracking-wider text-slate-500">
                    <th className="py-2.5 px-3">Campaign / Template</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Scheduled (UTC / TZ)</th>
                    <th className="py-2.5 px-3">Counts (Total / Sent / Deliv / Read / Fail)</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {campLoading ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-400">
                        Loading campaigns...
                      </td>
                    </tr>
                  ) : campaigns.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-400">
                        No WhatsApp marketing campaigns created yet.
                      </td>
                    </tr>
                  ) : (
                    campaigns.map((c) => {
                      const canCancel =
                        c.status === 'preparing' || c.status === 'scheduled' || c.status === 'processing';
                      return (
                        <tr key={c.id} className="hover:bg-slate-50">
                          <td className="py-2.5 px-3">
                            <div className="font-mono font-bold text-slate-900">{c.template}</div>
                            <div className="text-[10px] text-slate-500 font-mono">
                              {c.id} • Meta: {c.metaTemplateName} ({c.languageCode})
                            </div>
                          </td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold border uppercase ${getStatusBadgeClass(
                                c.status
                              )}`}
                            >
                              {c.status}
                            </span>
                            {c.lastErrorMessage && (
                              <div className="mt-1 text-[10px] text-rose-700 font-medium max-w-[260px] break-words">
                                {c.lastErrorCode ? `[${c.lastErrorCode}] ` : ''}
                                {c.lastErrorMessage}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">
                            <div>{new Date(c.scheduledAt).toLocaleString()}</div>
                            <div className="text-[10px] text-slate-400">{c.timezone}</div>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-[11px]">
                            <span className="font-bold">{c.totalCustomers}</span> /{' '}
                            <span className="text-sky-700 font-bold">{c.sentCount}</span> /{' '}
                            <span className="text-emerald-700 font-bold">{c.deliveredCount}</span> /{' '}
                            <span className="text-emerald-900 font-bold">{c.readCount}</span> /{' '}
                            <span className="text-rose-700 font-bold">{c.failedCount}</span>
                            {(c.skippedCount > 0 || c.cancelledCount > 0 || c.unknownCount > 0) && (
                              <div className="text-[10px] text-slate-500">
                                Skip: {c.skippedCount} • Cancel: {c.cancelledCount} • Unknown: {c.unknownCount}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                            <button
                              type="button"
                              onClick={() => loadCampaignDetail(c.id, 1)}
                              className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Recipients</span>
                            </button>
                            {canCancel && (
                              <button
                                type="button"
                                disabled={cancellingId === c.id}
                                onClick={() => handleCancelCampaign(c.id)}
                                className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                              >
                                <XCircle className="w-3.5 h-3.5" />
                                <span>{cancellingId === c.id ? 'Cancelling...' : 'Cancel'}</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {campTotalPages > 1 && (
              <div className="flex items-center justify-end gap-2 text-xs">
                <button
                  type="button"
                  disabled={campPage <= 1}
                  onClick={() => setCampPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  Prev
                </button>
                <span>
                  Page {campPage} / {campTotalPages}
                </span>
                <button
                  type="button"
                  disabled={campPage >= campTotalPages}
                  onClick={() => setCampPage((p) => Math.min(campTotalPages, p + 1))}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 2: SETUP
         ===================================================================== */}
      {activeTab === 'setup' && (
        <div className="space-y-6">
          {/* Server-only Star-Marked Read-Only Configuration */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-black uppercase tracking-wider text-slate-900 flex items-center gap-2">
                  <Lock className="w-4 h-4 text-emerald-700" />
                  <span>Server-Only WhatsApp Cloud API Credentials (global/config)</span>
                </h2>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Read strictly on the server. Values are star-marked (*) and non-editable in the browser.
                </p>
              </div>
              <span className="px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-bold flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Server Protected</span>
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {(
                [
                  { key: 'whatsappToken', label: 'whatsappToken' },
                  { key: 'whatsappPhoneId', label: 'whatsappPhoneId' },
                  { key: 'whatsappApiUrl', label: 'whatsappApiUrl' },
                ] as const
              ).map((field) => {
                const isConfigured = maskedConfig?.configured?.[field.key] ?? false;
                return (
                  <div key={field.key} className="space-y-1">
                    <label className="block text-[10px] font-bold uppercase text-slate-500 font-mono">
                      {field.label}
                    </label>
                    <input
                      type="text"
                      readOnly
                      disabled
                      value={isConfigured ? '****************' : '(Not configured)'}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-100 text-xs font-mono text-slate-700 cursor-not-allowed"
                    />
                    <span
                      className={`text-[10px] font-bold ${
                        isConfigured ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {isConfigured ? 'Configured on server' : 'Missing in global/config'}
                    </span>
                  </div>
                );
              })}
            </div>

            {maskedConfig?.fieldTypeWarnings && maskedConfig.fieldTypeWarnings.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4" />
                  <span>Unexpected Field Types Detected in global/config (Preserved, Not Overwritten):</span>
                </div>
                {maskedConfig.fieldTypeWarnings.map((w) => (
                  <div key={w.field} className="font-mono text-[11px]">
                    • {w.field}: found {w.actualType}, expected {w.expected}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* All 13 Template Image & Meta Mapping Cards */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-black uppercase tracking-wider text-slate-900">
                  Marketing Templates &amp; Header Images (13 Templates)
                </h2>
                <p className="text-[11px] text-slate-500">
                  Accepts authentic JPEG/PNG up to 5 MB. Stored as immutable versions under{' '}
                  <code>whatsappMarketing/{'{templateId}'}/{'{version}.{ext}'}</code>.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={syncingWaba}
                  onClick={handleSyncWabaTemplates}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 !text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingWaba ? 'animate-spin' : ''}`} />
                  <span>{syncingWaba ? 'Syncing WABA...' : 'Sync Meta Templates'}</span>
                </button>
                <button
                  type="button"
                  onClick={loadTemplates}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${templatesLoading ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </button>
              </div>
            </div>

            {templatesLoading ? (
              <div className="py-12 text-center text-slate-400 text-xs">
                <Loader2 className="w-6 h-6 animate-spin mx-auto mb-2 text-emerald-600" />
                Loading 13 template configurations...
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {templates.map((tpl) => {
                  const draft = metaDrafts[tpl.id] || {
                    metaTemplateName: tpl.metaTemplateName || '',
                    languageCode: tpl.languageCode || 'en',
                    supportsImageHeader: tpl.supportsImageHeader !== false,
                    bodyParameterKeysText: Array.isArray(tpl.bodyParameterKeys)
                      ? tpl.bodyParameterKeys.join(', ')
                      : '',
                  };
                  const pct = uploadProgress[tpl.id];
                  const fb = uploadFeedback[tpl.id];

                  return (
                    <div
                      key={tpl.id}
                      className="rounded-2xl border border-slate-200 bg-slate-50/50 p-4 space-y-3 flex flex-col justify-between"
                    >
                      <div className="space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-100 text-emerald-900">
                              {tpl.category}
                            </span>
                            <div className="font-mono text-xs font-bold text-slate-900 mt-1 break-all">
                              {tpl.id}
                            </div>
                            <div className="font-mono text-[10px] text-slate-500 break-all">
                              Field: {tpl.imageField}
                            </div>
                          </div>
                        </div>

                        {tpl.fieldTypeWarning && (
                          <div className="p-2 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800">
                            {tpl.fieldTypeWarning}
                          </div>
                        )}

                        {/* Current Image Preview */}
                        <div className="h-36 rounded-xl border border-slate-200 bg-white overflow-hidden flex items-center justify-center">
                          {tpl.imageUrl ? (
                            <img
                              src={tpl.imageUrl}
                              alt={tpl.id}
                              className="w-full h-full object-contain"
                            />
                          ) : (
                            <div className="text-center text-slate-400 text-[11px] px-2">
                              <ImageIcon className="w-6 h-6 mx-auto mb-1 opacity-50" />
                              No image configured
                            </div>
                          )}
                        </div>

                        {/* Upload / Replace Control + Progress */}
                        <div className="space-y-1.5">
                          <label className="w-full py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer">
                            <Upload className="w-3.5 h-3.5" />
                            <span>{tpl.imageUrl ? 'Replace Image (JPEG/PNG ≤ 5MB)' : 'Upload Image (JPEG/PNG ≤ 5MB)'}</span>
                            <input
                              type="file"
                              accept="image/jpeg,image/png"
                              className="hidden"
                              onChange={(e) => {
                                const f = e.target.files?.[0] || null;
                                handleUploadTemplateImage(tpl.id, f);
                                e.target.value = '';
                              }}
                            />
                          </label>

                          {pct !== undefined && pct > 0 && pct < 100 && (
                            <div className="w-full bg-slate-200 rounded-full h-2 overflow-hidden">
                              <div
                                className="bg-emerald-600 h-2 transition-all"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          )}
                        </div>

                        {/* Meta Template Mapping Inputs */}
                        <div className="space-y-2 pt-2 border-t border-slate-200">
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500">
                              Meta-Approved Template Name
                            </label>
                            <input
                              type="text"
                              value={draft.metaTemplateName}
                              placeholder="e.g. leafymart_onam_offer"
                              onChange={(e) =>
                                setMetaDrafts((prev) => ({
                                  ...prev,
                                  [tpl.id]: { ...draft, metaTemplateName: e.target.value },
                                }))
                              }
                              className="w-full mt-0.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-mono"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-2 items-center">
                            <div>
                              <label className="block text-[10px] font-bold uppercase text-slate-500">
                                Language Code
                              </label>
                              <input
                                type="text"
                                value={draft.languageCode}
                                placeholder="en"
                                onChange={(e) =>
                                  setMetaDrafts((prev) => ({
                                    ...prev,
                                    [tpl.id]: { ...draft, languageCode: e.target.value },
                                  }))
                                }
                                className="w-full mt-0.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-mono"
                              />
                            </div>
                            <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 pt-4 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={draft.supportsImageHeader}
                                onChange={(e) =>
                                  setMetaDrafts((prev) => ({
                                    ...prev,
                                    [tpl.id]: { ...draft, supportsImageHeader: e.target.checked },
                                  }))
                                }
                                className="rounded accent-emerald-600"
                              />
                              <span>Image Header</span>
                            </label>
                          </div>
                          <div>
                            <label className="block text-[10px] font-bold uppercase text-slate-500">
                              Body Parameters (Comma-separated, optional)
                            </label>
                            <input
                              type="text"
                              value={draft.bodyParameterKeysText}
                              placeholder="e.g. customerName (leave blank if none)"
                              onChange={(e) =>
                                setMetaDrafts((prev) => ({
                                  ...prev,
                                  [tpl.id]: { ...draft, bodyParameterKeysText: e.target.value },
                                }))
                              }
                              className="w-full mt-0.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-mono"
                            />
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              Use <code>customerName</code>, <code>phone</code>, or static text per <code>{'{{1}}'}</code>, <code>{'{{2}}'}</code>.
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="space-y-2 pt-2">
                        {fb && (
                          <div
                            className={`p-2 rounded-lg text-[11px] font-semibold break-words ${
                              fb.type === 'success'
                                ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                                : 'bg-rose-50 text-rose-800 border border-rose-200'
                            }`}
                          >
                            {fb.text}
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={savingMetaId === tpl.id}
                          onClick={() => handleSaveTemplateMeta(tpl.id)}
                          className="w-full py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 !text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-xs"
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>{savingMetaId === tpl.id ? 'Saving...' : 'Save'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          CONFIRMATION MODAL (Recipient Count & Template)
         ===================================================================== */}
      {confirmModalOpen && selectedTemplate && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-md p-6 space-y-4">
            <h3 className="text-base font-black text-slate-900">Confirm WhatsApp Campaign</h3>
            <div className="space-y-2 text-xs text-slate-700 bg-slate-50 p-4 rounded-xl border border-slate-200">
              <div className="flex justify-between">
                <span className="text-slate-500">Template:</span>
                <span className="font-mono font-bold text-slate-900">{selectedTemplate.id}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Meta Template:</span>
                <span className="font-mono font-bold text-slate-900">
                  {selectedTemplate.metaTemplateName} ({selectedTemplate.languageCode})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Unique Eligible Recipients:</span>
                <span className="font-black text-emerald-700">
                  {validationResult ? validationResult.uniqueEligibleCount : selectedCount}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Breakdown by Group:</span>
                <span className="font-bold text-slate-900">
                  Customers: {validationResult ? validationResult.sourceCounts.customer : selectedCustomerCount} • Leads:{' '}
                  {validationResult ? validationResult.sourceCounts.lead : selectedLeadCount}
                </span>
              </div>
              {validationResult && validationResult.excluded.length > 0 && (
                <div className="pt-1 border-t border-slate-200 text-[11px] text-amber-800">
                  <div className="font-bold">
                    Excluded ({validationResult.excluded.length}):
                  </div>
                  <ul className="list-disc pl-4 max-h-24 overflow-y-auto mt-1 space-y-0.5">
                    {validationResult.excluded.slice(0, 5).map((ex, i) => (
                      <li key={i}>
                        [{ex.sourceType}] {ex.sourceId}: {ex.reasonCode} — {ex.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-500">Schedule:</span>
                <span className="font-bold text-slate-900">
                  {dispatchMode === 'now'
                    ? 'Send Immediately'
                    : `${scheduleDate} ${scheduleTime} (${timezone})`}
                </span>
              </div>
            </div>
            <p className="text-[11px] text-slate-500">
              Consent and phone validity are rechecked server-side before every message dispatch.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={submittingCampaign}
                onClick={() => setConfirmModalOpen(false)}
                className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submittingCampaign}
                onClick={handleConfirmSubmit}
                className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {submittingCampaign && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{dispatchMode === 'now' ? 'Confirm & Send Now' : 'Confirm & Schedule'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          CAMPAIGN RECIPIENT RESULTS MODAL
         ===================================================================== */}
      {inspectCampaign && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 bg-emerald-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-sm font-black uppercase tracking-wider !text-white">
                  Recipient Results — {inspectCampaign.template}
                </h3>
                <p className="text-[11px] text-emerald-100 font-mono">
                  {inspectCampaign.id} • Status: {inspectCampaign.status}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectCampaign(null)}
                className="p-1.5 rounded-lg hover:bg-white/15 !text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold">
                  {(['', 'customer', 'lead'] as const).map((src) => (
                    <button
                      key={src || 'all'}
                      type="button"
                      onClick={() => {
                        setInspectSourceFilter(src);
                        loadCampaignDetail(inspectCampaign.id, 1, src);
                      }}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${
                        inspectSourceFilter === src
                          ? 'bg-emerald-700 !text-white'
                          : 'text-slate-700 hover:bg-white'
                      }`}
                    >
                      {src === '' ? 'All Sources' : src === 'customer' ? 'Customers' : 'Leads'}
                    </button>
                  ))}
                </div>
                {inspectCampaign.sourceCounts && (
                  <span className="text-[11px] text-slate-500 font-semibold">
                    Customers: {inspectCampaign.sourceCounts.customer} • Leads: {inspectCampaign.sourceCounts.lead}
                  </span>
                )}
              </div>
              {inspectLoading ? (
                <div className="py-10 text-center text-slate-400 text-xs">Loading recipients...</div>
              ) : (
                <div className="overflow-x-auto border border-slate-200 rounded-xl">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[10px] font-black uppercase text-slate-500">
                        <th className="py-2 px-3">Recipient</th>
                        <th className="py-2 px-3">Group</th>
                        <th className="py-2 px-3">Phone</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">Attempts</th>
                        <th className="py-2 px-3">WhatsApp Message ID</th>
                        <th className="py-2 px-3">Last Error / Reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {inspectRecipients.map((r) => (
                        <tr key={r.id}>
                          <td className="py-2 px-3 font-semibold text-slate-900">{r.name}</td>
                          <td className="py-2 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                r.sourceType === 'lead'
                                  ? 'bg-indigo-100 text-indigo-800'
                                  : 'bg-emerald-100 text-emerald-800'
                              }`}
                            >
                              {r.sourceType || 'customer'}
                            </span>
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-700">{r.mobileNumberpluscode}</td>
                          <td className="py-2 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold border uppercase ${getStatusBadgeClass(
                                r.status
                              )}`}
                            >
                              {r.status}
                            </span>
                          </td>
                          <td className="py-2 px-3 font-mono">{r.attemptCount}</td>
                          <td className="py-2 px-3 font-mono text-[10px] text-slate-600">
                            {r.whatsappMessageId || '—'}
                          </td>
                          <td className="py-2 px-3 text-[11px] text-rose-700">
                            {r.lastErrorCode ? `[${r.lastErrorCode}] ` : ''}
                            {r.lastErrorMessage || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="px-6 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between text-xs">
              <span>
                Page {inspectPage} / {inspectTotalPages}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={inspectPage <= 1}
                  onClick={() => loadCampaignDetail(inspectCampaign.id, inspectPage - 1)}
                  className="px-3 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  Prev
                </button>
                <button
                  type="button"
                  disabled={inspectPage >= inspectTotalPages}
                  onClick={() => loadCampaignDetail(inspectCampaign.id, inspectPage + 1)}
                  className="px-3 py-1 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
                >
                  Next
                </button>
                <button
                  type="button"
                  onClick={() => setInspectCampaign(null)}
                  className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 !text-white font-bold cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
