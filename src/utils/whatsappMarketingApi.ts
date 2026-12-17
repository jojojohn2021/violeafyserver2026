import { apiFetch } from './apiFetch';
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

export interface PaginatedCustomersResponse {
  success: boolean;
  items: WhatsAppMarketingCustomerRow[];
  page: number;
  limit: number;
  total: number;
  eligibleTotal: number;
  totalPages: number;
}

export interface PaginatedLeadsResponse {
  success: boolean;
  items: WhatsAppMarketingLeadRow[];
  page: number;
  limit: number;
  total: number;
  eligibleTotal: number;
  excludedConvertedCount: number;
  totalPages: number;
}

export interface TemplatesResponse {
  success: boolean;
  templates: WhatsAppMarketingTemplateItem[];
  maskedConfig: WhatsAppMarketingMaskedConfig;
  initializedFields?: string[];
}

export interface PaginatedCampaignsResponse {
  success: boolean;
  items: WhatsAppMarketingCampaign[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface CampaignDetailResponse {
  success: boolean;
  campaign: WhatsAppMarketingCampaign;
  recipients: WhatsAppMarketingRecipient[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface RecipientValidationResponse {
  success: boolean;
  uniqueEligibleCount: number;
  sourceCounts: { customer: number; lead: number };
  eligible: Array<{
    sourceType: WhatsAppRecipientSourceType;
    sourceId: string;
    name: string;
    e164: string;
  }>;
  excluded: Array<{
    sourceType: WhatsAppRecipientSourceType;
    sourceId: string;
    reasonCode: string;
    reason: string;
  }>;
}

async function parseJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({} as any));
  if (!res.ok) {
    const code = data?.code ? ` [${data.code}]` : '';
    throw new Error(data?.error || `Backend API error (${res.status})${code}. Ensure the WhatsApp Marketing backend service is reachable.`);
  }
  return data as T;
}

export async function fetchWhatsAppCustomers(params: {
  page: number;
  limit: number;
  search?: string;
  eligibleOnly?: boolean;
}): Promise<PaginatedCustomersResponse> {
  const qs = new URLSearchParams({
    page: String(params.page),
    limit: String(params.limit),
    search: params.search || '',
    eligibleOnly: String(Boolean(params.eligibleOnly)),
  });
  const res = await apiFetch(`/api/whatsapp/customers?${qs.toString()}`);
  return parseJson<PaginatedCustomersResponse>(res);
}

export async function fetchWhatsAppLeads(params: {
  page: number;
  limit: number;
  search?: string;
  eligibleOnly?: boolean;
}): Promise<PaginatedLeadsResponse> {
  const qs = new URLSearchParams({
    page: String(params.page),
    limit: String(params.limit),
    search: params.search || '',
    eligibleOnly: String(Boolean(params.eligibleOnly)),
  });
  const res = await apiFetch(`/api/whatsapp/leads?${qs.toString()}`);
  return parseJson<PaginatedLeadsResponse>(res);
}

export async function updateCustomerWhatsAppConsent(
  customerId: string,
  optIn: boolean,
  source = 'admin_crm_toggle'
): Promise<{ success: boolean; whatsappMarketingOptIn: boolean; whatsappMarketingOptOut: boolean }> {
  const res = await apiFetch(`/api/whatsapp/customers/${encodeURIComponent(customerId)}/consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ optIn, source }),
  });
  return parseJson(res);
}

export async function updateLeadWhatsAppConsent(
  leadId: string,
  optIn: boolean,
  source = 'admin_crm_toggle'
): Promise<{ success: boolean; whatsappMarketingOptIn: boolean; whatsappMarketingOptOut: boolean }> {
  const res = await apiFetch(`/api/whatsapp/leads/${encodeURIComponent(leadId)}/consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ optIn, source }),
  });
  return parseJson(res);
}

export async function validateWhatsAppRecipients(
  recipients: WhatsAppRecipientSelectionInput[]
): Promise<RecipientValidationResponse> {
  const res = await apiFetch('/api/whatsapp/recipients/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipients }),
  });
  return parseJson<RecipientValidationResponse>(res);
}

export async function fetchWhatsAppTemplates(): Promise<TemplatesResponse> {
  const res = await apiFetch('/api/whatsapp/templates');
  return parseJson<TemplatesResponse>(res);
}

export async function saveWhatsAppTemplateMeta(params: {
  templateId: WhatsAppMarketingTemplateId;
  metaTemplateName: string;
  languageCode: string;
  supportsImageHeader: boolean;
  requiresBodyParameters?: boolean;
  bodyParameterKeys?: string[];
}): Promise<{ success: boolean; templateId: string; meta: any }> {
  const res = await apiFetch('/api/whatsapp/templates/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJson(res);
}

export async function syncWhatsAppTemplates(): Promise<{
  success: boolean;
  syncedCount: number;
  graphApiVersion: string;
  templates: any[];
}> {
  const res = await apiFetch('/api/whatsapp/templates/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  return parseJson(res);
}

export async function uploadWhatsAppTemplateImage(
  templateId: WhatsAppMarketingTemplateId,
  file: File,
  onProgress?: (pct: number) => void
): Promise<{
  success: boolean;
  templateId: string;
  imageField: string;
  imageUrl: string;
  imageStoragePath: string;
}> {
  onProgress?.(20);
  const form = new FormData();
  form.append('templateId', templateId);
  form.append('image', file);

  const res = await apiFetch('/api/whatsapp/upload', {
    method: 'POST',
    body: form,
  });
  onProgress?.(90);
  const data = await parseJson<{
    success: boolean;
    templateId: string;
    imageField: string;
    imageUrl: string;
    imageStoragePath: string;
  }>(res);
  onProgress?.(100);
  return data;
}

export async function createWhatsAppCampaign(params: {
  mode: 'now' | 'schedule';
  template: WhatsAppMarketingTemplateId;
  recipients?: WhatsAppRecipientSelectionInput[];
  customerIds?: string[];
  scheduledDate?: string;
  scheduledTime?: string;
  timezone: string;
  idempotencyKey: string;
}): Promise<{
  success: boolean;
  campaign: WhatsAppMarketingCampaign;
  deduplicated: boolean;
  rejectedCount: number;
  excluded?: Array<{
    sourceType: WhatsAppRecipientSourceType;
    sourceId: string;
    reasonCode: string;
    reason: string;
  }>;
  sourceCounts?: { customer: number; lead: number };
}> {
  const endpoint = params.mode === 'now' ? '/api/whatsapp/send' : '/api/whatsapp/schedule';
  const res = await apiFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      template: params.template,
      recipients: params.recipients,
      customerIds: params.customerIds,
      scheduledDate: params.scheduledDate,
      scheduledTime: params.scheduledTime,
      timezone: params.timezone,
      idempotencyKey: params.idempotencyKey,
    }),
  });
  return parseJson(res);
}

export async function fetchWhatsAppCampaigns(page = 1, limit = 10): Promise<PaginatedCampaignsResponse> {
  const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
  const res = await apiFetch(`/api/whatsapp/campaigns?${qs.toString()}`);
  return parseJson<PaginatedCampaignsResponse>(res);
}

export async function fetchWhatsAppCampaignDetail(
  campaignId: string,
  page = 1,
  limit = 25,
  sourceType?: WhatsAppRecipientSourceType | ''
): Promise<CampaignDetailResponse> {
  const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (sourceType === 'customer' || sourceType === 'lead') {
    qs.set('sourceType', sourceType);
  }
  const res = await apiFetch(`/api/whatsapp/campaigns/${encodeURIComponent(campaignId)}?${qs.toString()}`);
  return parseJson<CampaignDetailResponse>(res);
}

export async function cancelWhatsAppCampaignApi(
  campaignId: string
): Promise<{ success: boolean; campaign: WhatsAppMarketingCampaign }> {
  const res = await apiFetch('/api/whatsapp/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ campaignId }),
  });
  return parseJson(res);
}

export async function fetchWhatsAppHealth(): Promise<{
  success: boolean;
  health: {
    tokenSource: string;
    hasAccessToken: boolean;
    hasPhoneNumberId: boolean;
    hasWabaId: boolean;
    hasWebhookAppSecret: boolean;
    hasWebhookVerifyToken: boolean;
    graphApiVersion: string;
    firestoreDatabaseId: string;
    dryRun: boolean;
    checkedAt: string;
  };
}> {
  const res = await apiFetch('/api/whatsapp/health');
  return parseJson(res);
}
