import { META_GRAPH_HOST, resolvePinnedGraphApiVersion } from '../config';

export interface MetaTemplateSyncItem {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  components: any[];
  hasImageHeader: boolean;
  bodyParamCount: number;
  bodyParamNames: string[];
  syncedAt: string;
}

/**
 * Builds a validated Meta Graph API URL strictly pinned to `https://graph.facebook.com/{version}/{path}`.
 */
export function buildPinnedMetaUrl(graphApiVersion: string, relativePath: string): string {
  const version = resolvePinnedGraphApiVersion(graphApiVersion);
  const cleanRel = String(relativePath || '').replace(/^\/+/, '');
  const full = `${META_GRAPH_HOST}/${version}/${cleanRel}`;
  const parsed = new URL(full);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'graph.facebook.com') {
    throw new Error('Blocked non-Meta Graph API host.');
  }
  return parsed.toString();
}

/**
 * Fetches WABA templates from `GET /{version}/{waba-id}/message_templates`
 * and extracts approval status, category, language, header type, and body parameters.
 */
export async function syncWabaTemplatesFromMeta(params: {
  accessToken: string;
  wabaId: string;
  graphApiVersion: string;
  fetchImpl?: typeof fetch;
}): Promise<MetaTemplateSyncItem[]> {
  if (!params.accessToken) {
    throw new Error('WhatsApp access token is not configured.');
  }
  if (!params.wabaId || !/^\d{5,30}$/.test(params.wabaId)) {
    throw new Error('WHATSAPP_WABA_ID is not configured or invalid.');
  }
  const fetchFn = params.fetchImpl || fetch;
  const url = buildPinnedMetaUrl(
    params.graphApiVersion,
    `${params.wabaId}/message_templates?limit=250`
  );

  const res = await fetchFn(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      Accept: 'application/json',
    },
  });
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok) {
    const msg = body?.error?.message || `Meta template sync failed (HTTP ${res.status})`;
    throw new Error(msg);
  }

  const syncedAt = new Date().toISOString();
  const data = Array.isArray(body?.data) ? body.data : [];

  return data.map((tpl: any) => {
    const components = Array.isArray(tpl.components) ? tpl.components : [];
    const header = components.find((c: any) => String(c.type || '').toUpperCase() === 'HEADER');
    const bodyComp = components.find((c: any) => String(c.type || '').toUpperCase() === 'BODY');
    const hasImageHeader = Boolean(header && String(header.format || '').toUpperCase() === 'IMAGE');

    const bodyText = String(bodyComp?.text || '');
    const placeholderMatches = Array.from(bodyText.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)).map((m) => m[1]);
    const uniqueNames = Array.from(new Set(placeholderMatches));

    return {
      id: String(tpl.id || `${tpl.name}_${tpl.language}`),
      name: String(tpl.name || ''),
      language: String(tpl.language || 'en'),
      status: String(tpl.status || 'UNKNOWN'),
      category: String(tpl.category || 'UNKNOWN'),
      components,
      hasImageHeader,
      bodyParamCount: uniqueNames.length,
      bodyParamNames: uniqueNames,
      syncedAt,
    };
  });
}

/**
 * Uploads binary image bytes to Meta Media API (`POST /{version}/{phone-id}/media`)
 * and returns the Meta `media_id`, enabling private Cloud Storage without public URLs.
 */
export async function uploadMediaToMeta(params: {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/png';
  fileName: string;
  fetchImpl?: typeof fetch;
}): Promise<{ mediaId: string }> {
  if (!params.accessToken) throw new Error('WhatsApp access token is not configured.');
  if (!params.phoneNumberId || !/^\d{5,30}$/.test(params.phoneNumberId)) {
    throw new Error('WhatsApp phone number ID is not configured or invalid.');
  }
  const fetchFn = params.fetchImpl || fetch;
  const url = buildPinnedMetaUrl(params.graphApiVersion, `${params.phoneNumberId}/media`);

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', params.mimeType);
  form.append('file', new Blob([new Uint8Array(params.buffer)], { type: params.mimeType }), params.fileName);

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
    body: form,
  });
  const body = await res.json().catch(() => ({} as any));
  if (!res.ok || !body?.id) {
    throw new Error(body?.error?.message || `Meta media upload failed (HTTP ${res.status})`);
  }
  return { mediaId: String(body.id) };
}
