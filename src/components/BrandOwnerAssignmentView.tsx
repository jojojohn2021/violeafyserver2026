import React, { useState, useEffect } from 'react';
import {
  UserCheck,
  Search,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  Package,
  Building2,
  Phone,
  Mail,
  X,
  Filter,
  Ban,
  ShieldCheck,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Info,
  Clock,
  Send,
  MessageSquare,
  Eye,
  Printer,
  MapPin,
} from 'lucide-react';
import { useCRM } from '../store';
import {
  brandOwnerRepository,
  orderRepository,
  shipmentBrandOwnerAssignmentRepository,
  shipmentTrackingRepository,
} from '../repositories/repositories';
import { auth } from '../firebase';
import { apiFetch } from '../utils/apiFetch';
import { BrandOwner } from '../types';

export interface SalesOrderRecord {
  id: string;
  orderNumber: string;
  customerId: string;
  customerName: string;
  customerMobile?: string;
  customerEmail?: string;
  products: any[];
  totalValue: number;
  paymentStatus: string;
  paymentMethod?: string;
  deliveryStatus: string;
  fulfilmentStatus: string;
  brandAssignments?: any[];
  createdAt: string;
  lastUpdated?: string;
  salesChannel?: string;
  salesPlatform?: string;
  invoiceId?: string;
  subtotal?: number;
  deliveryFee?: number;
  totalGstAmount?: number;
  totalTaxableValue?: number;
  courierAgency?: string;
  pickupDate?: string;
  shippingAddress?: any;
  customerAddress?: any;
  notes?: string;
}

// Pending-assignment statuses: NOT_STARTED (incl. PENDING / blank) and PROCESSING
export const isNotStartedDeliveryStatus = (status?: string): boolean => {
  const normalized = (status || '').toUpperCase().trim();
  return normalized === 'NOT_STARTED' || normalized === 'PENDING' || normalized === 'PROCESSING' || !normalized;
};

export const isPackingDeliveryStatus = (status?: string): boolean => {
  const normalized = (status || '').toUpperCase().trim();
  return normalized === 'PACKING';
};

export const isEligibleDeliveryStatus = (status?: string): boolean => {
  return isNotStartedDeliveryStatus(status) || isPackingDeliveryStatus(status);
};

export const STATUS_PRIORITY_ORDER: Record<string, number> = {
  NOT_STARTED: 1,
  PACKING: 2,
};

export const getStatusPriority = (status?: string): number => {
  if (isNotStartedDeliveryStatus(status)) return 1;
  if (isPackingDeliveryStatus(status)) return 2;
  return 3;
};

// Helper validation: check if deliveryStatus is COMPLETED or RETURNED (restricted)
export const isDeliveryStatusRestricted = (deliveryStatus?: string): boolean => {
  if (!deliveryStatus) return false;
  const normalized = deliveryStatus.trim().toUpperCase();
  return normalized === 'COMPLETED' || normalized === 'RETURNED' || normalized === 'DELIVERED';
};

// Helper: The Assign Owner button is disabled (disabled={true}, styled with cursor-not-allowed)
// for that particular row if it is in PACKING status, saved, or restricted.
// Otherwise it remains enabled (disabled={false}, cursor-pointer) for all other rows of the grid.
export const isRowAssignOwnerDisabled = (
  order: { deliveryStatus?: string; id?: string },
  savedOrderIds: Set<string> = new Set()
): boolean => {
  if (isDeliveryStatusRestricted(order.deliveryStatus)) return true;
  return isPackingDeliveryStatus(order.deliveryStatus) || (order.id ? savedOrderIds.has(order.id) : false);
};

export const BrandOwnerAssignmentView: React.FC = () => {
  const { products: globalProducts, customers: globalCustomers, customerDeliveryAddresses } = useCRM();
  const [orders, setOrders] = useState<SalesOrderRecord[]>([]);
  const [viewOrder, setViewOrder] = useState<SalesOrderRecord | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [brandOwnersList, setBrandOwnersList] = useState<BrandOwner[]>([]);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);
  // Saved order IDs persisted in localStorage so rows stay highlighted & locked across reloads
  const [savedOrderIds, setSavedOrderIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('boa_saved_order_ids');
      return new Set<string>(raw ? JSON.parse(raw) : []);
    } catch {
      return new Set<string>();
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('boa_saved_order_ids', JSON.stringify(Array.from(savedOrderIds)));
    } catch {
      // ignore storage errors
    }
  }, [savedOrderIds]);
  const [summaryMetrics, setSummaryMetrics] = useState({
    total: 0,
    assigned: 0,
    pending: 0,
    restricted: 0,
  });

  // Search & Filters
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [customerNameFilter, setCustomerNameFilter] = useState<string>('');
  const [mobileFilter, setMobileFilter] = useState<string>('');
  const [itemNameFilter, setItemNameFilter] = useState<string>('');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [assignmentStatusFilter, setAssignmentStatusFilter] = useState<'ALL' | 'ASSIGNED' | 'UNASSIGNED' | 'RESTRICTED'>('ALL');

  // Pagination
  const [page, setPage] = useState<number>(1);
  const [limit, setLimit] = useState<number>(10);
  const [paginationInfo, setPaginationInfo] = useState({
    page: 1,
    limit: 10,
    totalRecords: 0,
    totalPages: 1,
    hasPrevious: false,
    hasNext: false,
  });

  // Selected Order & Modal State
  const [selectedOrder, setSelectedOrder] = useState<SalesOrderRecord | null>(null);
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [modalDetailsLoading, setModalDetailsLoading] = useState<boolean>(false);
  const [brandAssignments, setBrandAssignments] = useState<{ brandOwnerAssignid?: string; shipid?: string; orderItemId: string; productId: string; brandOwnerId: string; brandOwnerName: string; contactEmail?: string; contactMobile?: string; whatsappNo?: string }[]>([]);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // Fetch Brand Owners Master List
  const fetchBrandOwners = async () => {
    try {
      const docs = await brandOwnerRepository.getAll();
      if (Array.isArray(docs) && docs.length > 0) {
        setBrandOwnersList(docs);
        return;
      }
    } catch (err) {
      console.warn('Direct Firestore fetch for brand owners failed, falling back to proxy API:', err);
    }

    try {
      const res = await apiFetch('/api/db/product_brand_owners');
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.docs)) {
          setBrandOwnersList(data.docs);
          return;
        }
      }
    } catch (err) {
      console.error('Error fetching brand owners from proxy API:', err);
    }
  };

  // Direct Firestore fallback for Sales Orders from sales_orders collection
  const fetchOrdersFromFirestore = async () => {
    try {
      const allOrders = await orderRepository.getAll();
      const eligibleOrders = (allOrders || []).filter((o: any) => isEligibleDeliveryStatus(o.deliveryStatus));

      const total = eligibleOrders.length;
      const assigned = eligibleOrders.filter(
        (o: any) => isPackingDeliveryStatus(o.deliveryStatus) || savedOrderIds.has(String(o.id || o.orderNumber))
      ).length;
      const pending = eligibleOrders.filter(
        (o: any) => isNotStartedDeliveryStatus(o.deliveryStatus) && !savedOrderIds.has(String(o.id || o.orderNumber))
      ).length;
      setSummaryMetrics({ total, assigned, pending, restricted: 0 });

      let filtered: SalesOrderRecord[] = eligibleOrders.map((o: any) => ({
        ...o,
        id: String(o.id || o.orderNumber),
        orderNumber: String(o.orderNumber || o.id),
        customerId: String(o.customerId || ''),
        customerName: String(o.customerName || 'Customer'),
        customerMobile: o.customerMobile || o.shippingAddress?.mobileNumber || o.mobile || '',
        customerEmail: o.customerEmail || o.shippingAddress?.email || o.email || '',
        products: Array.isArray(o.products) ? o.products : [],
        totalValue: Number(o.totalValue || o.customerGrandTotalPayable || o.total || 0),
        paymentStatus: String(o.paymentStatus || 'PAID'),
        paymentMethod: o.paymentMethod || '',
        deliveryStatus: String(o.deliveryStatus || 'NOT_STARTED'),
        fulfilmentStatus: String(o.fulfilmentStatus || o.fulfillmentStatus || 'ASSIGNED'),
        brandAssignments: Array.isArray(o.brandAssignments) ? o.brandAssignments : [],
        createdAt: o.createdAt || new Date().toISOString(),
        lastUpdated: o.lastUpdated || o.updatedAt || '',
        salesChannel: o.salesChannel || o.salesPlatform || '',
        salesPlatform: o.salesPlatform || '',
        invoiceId: o.invoiceId || '',
        subtotal: o.subtotal !== undefined ? Number(o.subtotal) : undefined,
        deliveryFee: o.deliveryFee !== undefined ? Number(o.deliveryFee) : undefined,
        totalGstAmount: o.totalGstAmount !== undefined ? Number(o.totalGstAmount) : undefined,
        totalTaxableValue: o.totalTaxableValue !== undefined ? Number(o.totalTaxableValue) : undefined,
        courierAgency: o.courierAgency || '',
        pickupDate: o.pickupDate || '',
        shippingAddress: o.shippingAddress || o.customerAddress || null,
        customerAddress: o.customerAddress || null,
      }));

      // Apply search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        filtered = filtered.filter(
          (o) =>
            o.orderNumber.toLowerCase().includes(q) ||
            o.customerName.toLowerCase().includes(q) ||
            (o.customerMobile && o.customerMobile.toLowerCase().includes(q))
        );
      }
      if (customerNameFilter.trim()) {
        const q = customerNameFilter.toLowerCase();
        filtered = filtered.filter((o) => o.customerName.toLowerCase().includes(q));
      }
      if (mobileFilter.trim()) {
        const q = mobileFilter.toLowerCase();
        filtered = filtered.filter((o) => o.customerMobile && o.customerMobile.toLowerCase().includes(q));
      }
      if (itemNameFilter.trim()) {
        const q = itemNameFilter.toLowerCase();
        filtered = filtered.filter((o) =>
          o.products.some((p: any) => (p.name || p.productName || '').toLowerCase().includes(q))
        );
      }
      if (dateFilter.trim()) {
        filtered = filtered.filter((o) => o.createdAt && o.createdAt.startsWith(dateFilter));
      }

      // Priority sort order: 1. NOT_STARTED -> 2. PACKING
      filtered.sort((a, b) => {
        const pA = getStatusPriority(a.deliveryStatus);
        const pB = getStatusPriority(b.deliveryStatus);
        if (pA !== pB) return pA - pB;
        return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
      });

      setPaginationInfo({
        page,
        limit,
        totalRecords: filtered.length,
        totalPages: Math.ceil(filtered.length / limit) || 1,
        hasPrevious: page > 1,
        hasNext: page < Math.ceil(filtered.length / limit),
      });

      const start = (page - 1) * limit;
      setOrders(filtered.slice(start, start + limit));
      return true;
    } catch (err: any) {
      console.error('Direct Firestore sales_orders fetch failed:', err);
      setOrders([]);
      showStatus(err?.message || 'Error fetching orders from sales_orders database table.', 'error');
      return false;
    }
  };

  // Fetch Sales Orders populated from sales_orders tables
  const fetchOrders = async () => {
    setLoading(true);
    let loadedFromApi = false;

    try {
      const endpoint = '/api/operations/brand-owner-assignment';
      const params = new URLSearchParams();
      if (itemNameFilter) params.append('itemName', itemNameFilter);
      if (customerNameFilter) params.append('customerName', customerNameFilter);
      if (mobileFilter) params.append('mobile', mobileFilter);
      if (dateFilter) params.append('date', dateFilter);
      if (searchQuery) params.append('search', searchQuery);
      params.append('page', String(page));
      params.append('limit', String(limit));

      const res = await apiFetch(`${endpoint}?${params.toString()}`);
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await res.json();
          if (data && data.success) {
            const rawOrders: SalesOrderRecord[] = data.records || data.orders || [];
            const fetchedOrders: SalesOrderRecord[] = rawOrders.filter((o: any) =>
              isEligibleDeliveryStatus(o.deliveryStatus)
            );
            fetchedOrders.sort((a, b) => {
              const pA = getStatusPriority(a.deliveryStatus);
              const pB = getStatusPriority(b.deliveryStatus);
              if (pA !== pB) return pA - pB;
              return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
            });
            setOrders(fetchedOrders);
            if (data.summary) {
              setSummaryMetrics(data.summary);
            } else {
              const total = data.pagination?.totalRecords || fetchedOrders.length;
              const assigned = fetchedOrders.filter(
                (o) => isPackingDeliveryStatus(o.deliveryStatus) || savedOrderIds.has(o.id)
              ).length;
              const pending = fetchedOrders.filter(
                (o) => isNotStartedDeliveryStatus(o.deliveryStatus) && !savedOrderIds.has(o.id)
              ).length;
              setSummaryMetrics({ total, assigned, pending, restricted: 0 });
            }

            if (data.pagination) {
              setPaginationInfo(data.pagination);
            } else {
              setPaginationInfo({
                page: 1,
                limit,
                totalRecords: fetchedOrders.length,
                totalPages: Math.ceil(fetchedOrders.length / limit) || 1,
                hasPrevious: page > 1,
                hasNext: page < Math.ceil(fetchedOrders.length / limit),
              });
            }
            loadedFromApi = true;
          }
        }
      }
    } catch (apiErr) {
      console.warn('API endpoint fetch fallback to direct Firestore:', apiErr);
    }

    if (!loadedFromApi) {
      await fetchOrdersFromFirestore();
    }

    setLoading(false);
  };

  useEffect(() => {
    fetchBrandOwners();
  }, []);

  useEffect(() => {
    fetchOrders();
  }, [page, limit, assignmentStatusFilter]);

  const showStatus = (text: string, type: 'success' | 'error' | 'warning' = 'success') => {
    setStatusMessage({ type, text });
    setTimeout(() => setStatusMessage(null), 5000);
  };


  const getDeliveryStatusBadgeClass = (deliveryStatus?: string) => {
    const status = (deliveryStatus || '').toUpperCase().trim();
    if (status === 'COMPLETED' || status === 'DELIVERED') {
      return 'bg-emerald-100 text-emerald-800 border border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800';
    }
    if (status === 'RETURNED') {
      return 'bg-rose-100 text-rose-800 border border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800';
    }
    if (status === 'PACKING') {
      return 'bg-green-100 text-green-800 border border-green-300 dark:bg-green-950/60 dark:text-green-300 dark:border-green-800';
    }
    if (status === 'SHIPPED' || status === 'DISPATCHED') {
      return 'bg-lime-100 text-lime-800 border border-lime-300 dark:bg-lime-950/60 dark:text-lime-300 dark:border-lime-800';
    }
    return 'bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800';
  };

  const getItemIdKey = (prod: any, idx: number) => `item_${prod?.productId || prod?.id || idx}`;
  const getProdKey = (prod: any, idx: number) => String(prod?.productId || prod?.id || `p_${idx}`);

  // Calculate order assignment status: PACKING means assigned, NOT_STARTED means pending
  const getOrderAssignmentStatus = (order: SalesOrderRecord) => {
    if (isDeliveryStatusRestricted(order.deliveryStatus)) return 'RESTRICTED';
    if (isPackingDeliveryStatus(order.deliveryStatus) || savedOrderIds.has(order.id)) {
      return 'ASSIGNED';
    }
    return 'UNASSIGNED';
  };

  // Open Modal for Assignment with validation
  const openAssignmentModal = async (order: SalesOrderRecord) => {
    // DATA VALIDATION: deliveryStatus field value should not be COMPLETED or RETURNED
    if (isDeliveryStatusRestricted(order.deliveryStatus)) {
      showStatus(
        `Data validation restricted: Sales order ${order.orderNumber || order.id} has deliveryStatus '${order.deliveryStatus}'. Assignment is NOT allowed for COMPLETED or RETURNED orders.`,
        'warning'
      );
      return;
    }

    setSelectedOrder(order);
    setIsModalOpen(true);
    setModalDetailsLoading(true);

    try {
      const res = await apiFetch(`/api/operations/orders/${order.id}`);
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await res.json();
          if (data && data.success && data.order) {
            const fetchedAssignments = data.brandAssignments || [];
            const initialMap = (data.order.products || order.products || []).map((p: any, idx: number) => {
              const pKey = getProdKey(p, idx);
              const iKey = getItemIdKey(p, idx);
              const existingMatch = fetchedAssignments.find(
                (b: any) => String(b.productId) === pKey || b.orderItemId === iKey
              );
              const boObj = brandOwnersList.find(
                (bo) => bo.name?.toLowerCase().trim() === existingMatch?.brandOwnerName?.toLowerCase().trim() || String(bo.id) === String(existingMatch?.brandOwnerId)
              );
              return {
                brandOwnerAssignid: existingMatch?.brandOwnerAssignid || existingMatch?.id || `boa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                shipid: existingMatch?.shipid,
                orderItemId: iKey,
                productId: pKey,
                brandOwnerId: existingMatch?.brandOwnerId || boObj?.id || '',
                brandOwnerName: existingMatch?.brandOwnerName || boObj?.name || '',
                contactEmail: existingMatch?.contactEmail || boObj?.contactEmail || boObj?.email || '',
                contactMobile: existingMatch?.contactMobile || boObj?.contactMobile || (boObj as any)?.phone || '',
                whatsappNo: existingMatch?.whatsappNo || boObj?.whatsappNo || '',
              };
            });
            setBrandAssignments(initialMap);
            setModalDetailsLoading(false);
            return;
          }
        }
      }
    } catch (err) {
      console.warn('Failed to load detailed order record from API, building fallback state:', err);
    }

    // Fallback assignment list initialization
    const fallbackAssignments = (order.products || []).map((p: any, idx: number) => {
      const pKey = getProdKey(p, idx);
      const iKey = getItemIdKey(p, idx);
      const existingMatch = (order.brandAssignments || []).find(
        (b: any) => String(b.productId) === pKey || b.orderItemId === iKey
      );
      const boObj = brandOwnersList.find(
        (bo) => bo.name?.toLowerCase().trim() === existingMatch?.brandOwnerName?.toLowerCase().trim() || String(bo.id) === String(existingMatch?.brandOwnerId)
      );
      return {
        brandOwnerAssignid: existingMatch?.brandOwnerAssignid || existingMatch?.id || `boa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        shipid: existingMatch?.shipid,
        orderItemId: iKey,
        productId: pKey,
        brandOwnerId: existingMatch?.brandOwnerId || boObj?.id || '',
        brandOwnerName: existingMatch?.brandOwnerName || boObj?.name || '',
        contactEmail: existingMatch?.contactEmail || boObj?.contactEmail || boObj?.email || '',
        contactMobile: existingMatch?.contactMobile || boObj?.contactMobile || (boObj as any)?.phone || '',
        whatsappNo: existingMatch?.whatsappNo || boObj?.whatsappNo || '',
      };
    });
    setBrandAssignments(fallbackAssignments);
    setModalDetailsLoading(false);
  };

  // Change selected Brand Owner for an item
  const handleItemBrandOwnerSelect = (idx: number, newOwnerId: string) => {
    const selectedOwner = brandOwnersList.find((b) => String(b.id) === String(newOwnerId));
    setBrandAssignments((prev) => {
      const updated = [...prev];
      if (updated[idx]) {
        updated[idx] = {
          ...updated[idx],
          brandOwnerId: selectedOwner ? selectedOwner.id : '',
          brandOwnerName: selectedOwner ? selectedOwner.name : '',
          contactEmail: selectedOwner ? (selectedOwner.contactEmail || selectedOwner.email || '') : '',
          contactMobile: selectedOwner ? (selectedOwner.contactMobile || selectedOwner.contactPhone || (selectedOwner as any)?.phone || '') : '',
          whatsappNo: selectedOwner ? (selectedOwner.whatsappNo || '') : '',
        };
      }
      return updated;
    });
  };

  // Save Brand Owner Assignments API
  const handleSaveAssignments = async () => {
    if (!selectedOrder || submitting) return;

    // DATA VALIDATION CONSTRAINT RE-CHECK
    if (isDeliveryStatusRestricted(selectedOrder.deliveryStatus)) {
      showStatus(
        `Data validation restricted: Cannot assign brand owners for order with deliveryStatus '${selectedOrder.deliveryStatus}'. Value must NOT be COMPLETED or RETURNED.`,
        'error'
      );
      return;
    }

    const validAssignments = brandAssignments
      .filter((a) => a.brandOwnerId && a.brandOwnerName && a.brandOwnerName !== '-- Select Brand Owner --')
      .map((a) => ({
        ...a,
        brandOwnerAssignid: a.brandOwnerAssignid || `boa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      }));

    if (validAssignments.length === 0) {
      showStatus('Please select a valid Brand Owner for at least one item before saving.', 'error');
      return;
    }

    setSubmitting(true);
    let saved = false;

    // 1. Try authoritative operations API
    try {
      const res = await apiFetch(`/api/operations/orders/${selectedOrder.id}/brand-owner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assignments: validAssignments,
          assignedBy: 'Ops Admin',
        }),
      });
      if (res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await res.json();
          if (data && data.success) {
            saved = true;
          }
        }
      } else if (res.status === 400) {
        const data = await res.json().catch(() => ({} as any));
        showStatus(data?.error || 'Validation failed on server. Assignment not saved.', 'error');
        setSubmitting(false);
        return;
      }
    } catch (apiErr) {
      console.warn('API save fallback to direct Firestore:', apiErr);
    }

    // 2. Direct Firestore fallback
    if (!saved) {
      try {
        const now = new Date().toISOString();
        const updatedDeliveryStatus = 'PACKING';

        // Update sales_orders document directly
        await orderRepository.update(selectedOrder.id, {
          deliveryStatus: updatedDeliveryStatus as any,
          brandAssignments: validAssignments,
          lastUpdated: now,
        } as any);

        // Group into parent fulfilment document with items child array
        const boaItems = validAssignments.map((a) => {
          const prodMatch = (selectedOrder.products || []).find(
            (p: any, idx: number) => getProdKey(p, idx) === a.productId || getItemIdKey(p, idx) === a.orderItemId
          );
          const masterProd: any = (globalProducts || []).find((p: any) => String(p.id) === String(a.productId));
          const packingSize = prodMatch?.packingSize || prodMatch?.packingsize || prodMatch?.orderpackingsize || masterProd?.packingSize || 'Standard';
          const unit = prodMatch?.unit || prodMatch?.orderunit || 'PCS';
          const qty = Number(prodMatch?.quantity ?? prodMatch?.qty ?? 1);
          const today = now.split('T')[0];

          return {
            id: a.brandOwnerAssignid,
            shipid: a.shipid || `ship_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            brandOwnerAssignid: a.brandOwnerAssignid,
            salesOrderId: String(selectedOrder.id),
            orderItemId: a.orderItemId,
            itemId: a.orderItemId,
            productId: a.productId,
            productName: prodMatch?.name || prodMatch?.productName || 'Product Item',
            brandOwnerId: a.brandOwnerId,
            brandOwnerName: a.brandOwnerName,
            orderpackingsize: packingSize,
            orderunit: unit,
            orderqty: qty,
            outpackdate: today,
            outpackingsize: packingSize,
            outunit: unit,
            outquantity: qty,
            outstatus: 'PACKING',
            outbalanceqty: 0,
            outexpecteddateofdespatchdate: today,
            outdealyreasons: '',
            fulfillmentstatus: 'ASSIGNED',
            itemstatus: 'ASSIGNED',
            orderfulfilment: [],
            createdAt: now,
            updatedAt: now,
          };
        });

        const parentFulfilDoc = {
          id: `fulfil_${selectedOrder.id}`,
          salesOrderId: String(selectedOrder.id),
          orderNumber: String(selectedOrder.orderNumber || selectedOrder.id),
          customerId: String(selectedOrder.customerId || ''),
          customerName: String(selectedOrder.customerName || ''),
          customerMobile: String(selectedOrder.customerMobile || ''),
          deliveryStatus: updatedDeliveryStatus,
          status: 'ASSIGNED',
          items: boaItems,
          createdAt: now,
          updatedAt: now,
        };

        try {
          await shipmentBrandOwnerAssignmentRepository.update(parentFulfilDoc.id, parentFulfilDoc as any);
        } catch {
          await shipmentBrandOwnerAssignmentRepository.create(parentFulfilDoc as any);
        }

        for (const item of boaItems) {
          try {
            await shipmentTrackingRepository.create({
              id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
              shipid: item.shipid,
              salesOrderId: String(selectedOrder.id || item.salesOrderId || ''),
              createdAt: new Date(),
              deliverystatus: updatedDeliveryStatus,
              outpackingstatus: 'PACKING',
              updatedby: auth?.currentUser?.email || auth?.currentUser?.uid || 'Ops Admin',
            });
          } catch (auditErr) {
            console.warn('[BrandOwnerAssignmentView] Warning creating shipment_tracking audit log:', auditErr);
          }
        }

        saved = true;
      } catch (repoErr: any) {
        console.error('Direct Firestore save failed:', repoErr);
        showStatus(repoErr?.message || 'Failed to save brand owner assignments to database.', 'error');
        setSubmitting(false);
        return;
      }
    }

    if (saved) {
      if (selectedOrder) {
        selectedOrder.deliveryStatus = 'PACKING';
        selectedOrder.brandAssignments = validAssignments;
      }
      setSavedOrderIds((prev) => new Set(prev).add(selectedOrder.id));
      setOrders((prev) =>
        prev.map((o) =>
          o.id === selectedOrder.id
            ? { ...o, deliveryStatus: 'PACKING', brandAssignments: validAssignments }
            : o
        )
      );
      setSummaryMetrics((prev) => ({
        ...prev,
        assigned: prev.assigned + 1,
        pending: Math.max(0, prev.pending - 1),
      }));
      showStatus('Brand Owner Assignments saved successfully! Delivery status updated to PACKING.');
      setIsModalOpen(false);
      fetchOrders();
    }
    setSubmitting(false);
  };

  // Filter orders locally if needed and sort by status priority: 1. NOT_STARTED -> 2. PACKING
  const filteredOrders = orders
    .filter((order) => {
      if (!isEligibleDeliveryStatus(order.deliveryStatus)) return false;
      const status = getOrderAssignmentStatus(order);
      if (assignmentStatusFilter === 'ASSIGNED' && status !== 'ASSIGNED') return false;
      if (assignmentStatusFilter === 'UNASSIGNED' && status !== 'UNASSIGNED') return false;
      if (assignmentStatusFilter === 'RESTRICTED' && status !== 'RESTRICTED') return false;
      return true;
    })
    .sort((a, b) => {
      const pA = getStatusPriority(a.deliveryStatus);
      const pB = getStatusPriority(b.deliveryStatus);
      if (pA !== pB) return pA - pB;
      return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
    });

  // Calculate metrics
  const totalCount = summaryMetrics.total || paginationInfo.totalRecords || orders.length;
  const restrictedCount = summaryMetrics.restricted;
  const assignedCount = summaryMetrics.assigned;
  const pendingCount = summaryMetrics.pending;

  // Resolve full delivery address, contact phone, email, and brand owners for an order
  const resolveOrderDeliveryDetails = (order: SalesOrderRecord) => {
    const normalizePhone = (v: any) => {
      const d = String(v || '').replace(/\D/g, '');
      return d.length >= 10 ? d.slice(-10) : d;
    };

    const ship = order.shippingAddress || order.customerAddress || {};
    const orderPhoneNorm = normalizePhone(ship.mobileNumber || order.customerMobile || (order as any).customerPhone);
    const orderEmailNorm = String(ship.email || order.customerEmail || '').trim().toLowerCase();
    const orderCustId = String(order.customerId || '').trim();

    const matchedCustomer = (globalCustomers || []).find((c: any) => {
      if (!c) return false;
      const cId = String(c.id || c.customerId || '').trim();
      const cAuthUid = String(c.authUid || '').trim();
      const cPhone = normalizePhone(c.mobileNumber || c.phone || c.mobileNumberpluscode);
      const cEmail = String(c.email || '').trim().toLowerCase();
      return (
        (orderCustId && (cId === orderCustId || (cAuthUid && cAuthUid === orderCustId))) ||
        (orderPhoneNorm && cPhone && orderPhoneNorm === cPhone) ||
        (orderEmailNorm && cEmail && orderEmailNorm === cEmail)
      );
    });

    const matchedAddress: any = (customerDeliveryAddresses || []).find((a: any) => {
      if (!a) return false;
      const aCustId = String(a.customerId || a.userId || '').trim();
      const aPhone = normalizePhone(a.mobileNumber || a.phone);
      return (
        (orderCustId && aCustId === orderCustId) ||
        (matchedCustomer?.id && aCustId === matchedCustomer.id) ||
        (orderPhoneNorm && aPhone && orderPhoneNorm === aPhone)
      );
    });

    const recipientName = String(
      ship.name || order.customerName || matchedAddress?.name || matchedCustomer?.name || 'Customer'
    ).trim();

    const contactPhone = String(
      ship.mobileNumber ||
        order.customerMobile ||
        (order as any).customerPhone ||
        (order as any).mobile ||
        matchedAddress?.mobileNumber ||
        matchedCustomer?.mobileNumber ||
        matchedCustomer?.phone ||
        'N/A'
    ).trim();

    const contactEmail = String(
      ship.email || order.customerEmail || matchedAddress?.email || matchedCustomer?.email || 'N/A'
    ).trim();

    const addressLine = String(
      ship.addressLine ||
        ship.address ||
        ship.street ||
        matchedAddress?.addressLine ||
        matchedAddress?.address ||
        matchedCustomer?.address ||
        ''
    ).trim();

    const city = String(ship.city || matchedAddress?.city || '').trim();
    const district = String(
      ship.district || (order as any).customerDistrict || matchedAddress?.district || matchedCustomer?.district || ''
    ).trim();
    const state = String(
      ship.state ||
        (order as any).customerState ||
        (order as any).shippingState ||
        (order as any).state ||
        matchedAddress?.state ||
        matchedCustomer?.state ||
        ''
    ).trim();
    const pincode = String(
      ship.pincode || (order as any).pincode || matchedAddress?.pincode || matchedCustomer?.pincode || ''
    ).trim();

    const formattedAddressParts = [
      addressLine,
      [city, district].filter((v, idx, arr) => v && arr.indexOf(v) === idx).join(', '),
      [state, pincode ? `PIN: ${pincode}` : ''].filter(Boolean).join(' - '),
    ].filter(Boolean);

    const fullDeliveryAddress =
      formattedAddressParts.length > 0 ? formattedAddressParts.join(', ') : 'Address not available';

    const assignedOwners = Array.from(
      new Set(
        (order.brandAssignments || [])
          .map((b: any) => b.brandOwnerName)
          .filter((name: string) => name && name !== '-- Select Brand Owner --')
      )
    );

    return {
      recipientName,
      contactPhone,
      contactEmail,
      addressLine,
      city,
      district,
      state,
      pincode,
      fullDeliveryAddress,
      assignedOwners,
    };
  };

  const escapeHtml = (val: any): string =>
    String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const handlePrintOrderDetails = (order: SalesOrderRecord) => {
    const details = resolveOrderDeliveryDetails(order);
    const items = Array.isArray(order.products) ? order.products : [];
    const orderDate = order.createdAt ? new Date(order.createdAt).toLocaleString() : 'N/A';

    const itemsRowsHtml = items
      .map((item: any, idx: number) => {
        const itemName = item.productName || item.name || 'Product';
        const qty = Number(item.quantity || item.qty || 1);
        const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
        const lineTotal = Number(item.gstInclusiveAmount ?? item.total ?? unitPrice * qty);
        const packInfo = [item.packingSize, item.unit].filter(Boolean).join(' ');
        const matchedAssignment = (order.brandAssignments || []).find(
          (a: any) => a.productId === item.productId || a.orderItemId === (item.id || item.orderItemId || `item_${idx}`)
        );
        const ownerLabel =
          matchedAssignment?.brandOwnerName || item.brandOwner || details.assignedOwners.join(', ') || 'Unassigned';

        return `
          <tr>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:center;">${idx + 1}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;">
              <div style="font-weight:700;color:#0f172a;">${escapeHtml(itemName)}</div>
              ${packInfo ? `<div style="font-size:11px;color:#475569;">Pack: ${escapeHtml(packInfo)}</div>` : ''}
              ${item.brand ? `<div style="font-size:11px;color:#475569;">Brand: ${escapeHtml(item.brand)}</div>` : ''}
            </td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;">${escapeHtml(ownerLabel)}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:center;font-weight:700;">${qty}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:right;">&#8377;${unitPrice.toFixed(2)}</td>
            <td style="padding:8px 10px;border:1px solid #cbd5e1;text-align:right;font-weight:700;">&#8377;${lineTotal.toFixed(2)}</td>
          </tr>
        `;
      })
      .join('');

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Order ${escapeHtml(order.orderNumber || order.id)} - Delivery &amp; Brand Owner Sheet</title>
  <style>
    @page { size: A4; margin: 14mm; }
    body { font-family: Arial, Helvetica, sans-serif; color: #0f172a; margin: 0; padding: 16px; font-size: 13px; line-height: 1.45; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #166534; padding-bottom: 12px; margin-bottom: 16px; }
    .title { font-size: 20px; font-weight: 800; color: #14532d; margin: 0; }
    .subtitle { font-size: 12px; color: #475569; margin-top: 3px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 16px; }
    .card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px 14px; background: #f8fafc; }
    .card-title { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #166534; margin: 0 0 8px 0; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; }
    .row { margin: 4px 0; }
    .label { font-weight: 700; color: #334155; }
    .phone-highlight { font-size: 15px; font-weight: 800; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th { background: #f0fdf4; color: #14532d; border: 1px solid #cbd5e1; padding: 8px 10px; font-size: 11px; text-transform: uppercase; text-align: left; }
    .totals { margin-top: 14px; display: flex; justify-content: flex-end; }
    .totals-box { width: 280px; border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 14px; background: #f8fafc; }
    .totals-row { display: flex; justify-content: space-between; padding: 3px 0; }
    .totals-grand { border-top: 2px solid #166534; margin-top: 6px; padding-top: 6px; font-size: 15px; font-weight: 800; color: #14532d; }
    .footer { margin-top: 20px; font-size: 11px; color: #64748b; text-align: center; border-top: 1px dashed #cbd5e1; padding-top: 8px; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1 class="title">LeafyMart — Order &amp; Delivery Slip</h1>
      <div class="subtitle">Brand Owner Assignment &amp; Fulfilment Details</div>
    </div>
    <div style="text-align:right;">
      <div style="font-size:16px;font-weight:800;font-family:monospace;">${escapeHtml(order.orderNumber || order.id)}</div>
      <div style="font-size:12px;color:#475569;">Date: ${escapeHtml(orderDate)}</div>
      ${order.invoiceId ? `<div style="font-size:11px;color:#475569;">Invoice: ${escapeHtml(order.invoiceId)}</div>` : ''}
    </div>
  </div>

  <div class="grid">
    <div class="card">
      <div class="card-title">Delivery Address &amp; Contact Phone</div>
      <div class="row"><span class="label">Recipient Name:</span> <strong>${escapeHtml(details.recipientName)}</strong></div>
      <div class="row"><span class="label">Contact Phone No:</span> <span class="phone-highlight">${escapeHtml(details.contactPhone)}</span></div>
      <div class="row"><span class="label">Email:</span> ${escapeHtml(details.contactEmail)}</div>
      <div class="row" style="margin-top:8px;"><span class="label">Delivery Address:</span><br/>${escapeHtml(details.addressLine || details.fullDeliveryAddress)}</div>
      ${details.city || details.district ? `<div class="row"><span class="label">City / District:</span> ${escapeHtml([details.city, details.district].filter(Boolean).join(', '))}</div>` : ''}
      ${details.state || details.pincode ? `<div class="row"><span class="label">State / PIN:</span> ${escapeHtml([details.state, details.pincode ? `PIN: ${details.pincode}` : ''].filter(Boolean).join(' - '))}</div>` : ''}
    </div>

    <div class="card">
      <div class="card-title">Order &amp; Brand Owner Summary</div>
      <div class="row"><span class="label">Sales Order #:</span> <span style="font-family:monospace;">${escapeHtml(order.orderNumber || order.id)}</span></div>
      <div class="row"><span class="label">Delivery Status:</span> ${escapeHtml(order.deliveryStatus || 'Pending')}</div>
      <div class="row"><span class="label">Payment Status:</span> ${escapeHtml(order.paymentStatus || 'N/A')}${order.paymentMethod ? ` (${escapeHtml(order.paymentMethod)})` : ''}</div>
      <div class="row"><span class="label">Assigned Brand Owner(s):</span> <strong>${escapeHtml(details.assignedOwners.length > 0 ? details.assignedOwners.join(', ') : 'Unassigned')}</strong></div>
      ${order.salesPlatform || order.salesChannel ? `<div class="row"><span class="label">Sales Channel:</span> ${escapeHtml(order.salesPlatform || order.salesChannel)}</div>` : ''}
      ${order.courierAgency ? `<div class="row"><span class="label">Courier Agency:</span> ${escapeHtml(order.courierAgency)}</div>` : ''}
      ${order.pickupDate ? `<div class="row"><span class="label">Pickup Date:</span> ${escapeHtml(order.pickupDate)}</div>` : ''}
    </div>
  </div>

  <div style="font-size:12px;font-weight:800;text-transform:uppercase;color:#166534;margin-bottom:4px;">Order Items (${items.length})</div>
  <table>
    <thead>
      <tr>
        <th style="width:36px;text-align:center;">#</th>
        <th>Product Details</th>
        <th>Brand Owner</th>
        <th style="width:55px;text-align:center;">Qty</th>
        <th style="width:95px;text-align:right;">Unit Price</th>
        <th style="width:105px;text-align:right;">Line Total</th>
      </tr>
    </thead>
    <tbody>
      ${itemsRowsHtml || '<tr><td colspan="6" style="padding:12px;text-align:center;color:#64748b;border:1px solid #cbd5e1;">No items listed</td></tr>'}
    </tbody>
  </table>

  <div class="totals">
    <div class="totals-box">
      ${order.subtotal !== undefined ? `<div class="totals-row"><span>Subtotal</span><span>&#8377;${Number(order.subtotal).toFixed(2)}</span></div>` : ''}
      ${order.totalTaxableValue !== undefined ? `<div class="totals-row"><span>Taxable Value</span><span>&#8377;${Number(order.totalTaxableValue).toFixed(2)}</span></div>` : ''}
      ${order.totalGstAmount !== undefined ? `<div class="totals-row"><span>Total GST</span><span>&#8377;${Number(order.totalGstAmount).toFixed(2)}</span></div>` : ''}
      ${order.deliveryFee !== undefined ? `<div class="totals-row"><span>Delivery Fee</span><span>&#8377;${Number(order.deliveryFee).toFixed(2)}</span></div>` : ''}
      <div class="totals-row totals-grand"><span>Grand Total</span><span>&#8377;${Number(order.totalValue || 0).toFixed(2)}</span></div>
    </div>
  </div>

  <div class="footer">Printed from LeafyMart Brand Owner Assignment Module • ${escapeHtml(new Date().toLocaleString())}</div>
  <script>
    window.onload = function() {
      window.focus();
      window.print();
    };
  </script>
</body>
</html>`;

    const printWin = window.open('', '_blank', 'width=900,height=750');
    if (printWin) {
      printWin.document.open();
      printWin.document.write(html);
      printWin.document.close();
    }
  };

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-[1600px] mx-auto text-slate-900 dark:text-slate-100">
      {/* Top Banner & Header - Project Fresh Green & Lime Theme */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 bg-gradient-to-r from-emerald-800 via-green-900 to-emerald-950 p-6 rounded-2xl text-white shadow-xl border border-green-700/50">
        <div>
          <div className="flex items-center space-x-3 mb-2">
            <div className="p-2.5 bg-emerald-500/20 rounded-xl border border-emerald-400/30 text-emerald-300">
              <UserCheck className="w-7 h-7" />
            </div>
            <div>
              <h1 className="text-2xl md:text-3xl font-bold tracking-tight">Brand Owner Assignment Module</h1>
              <p className="text-xs md:text-sm text-green-100/90">
                Populates sales orders records from <span className="font-mono text-emerald-300 font-semibold">sales_orders</span> table. Standard data validation enforced.
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center space-x-3">
          <button
            onClick={() => fetchOrders()}
            className="flex items-center space-x-2 px-4 py-2.5 bg-green-600 hover:bg-green-700 border border-green-500 text-white rounded-xl text-sm font-semibold transition-all duration-200 shadow-md backdrop-blur-md active:scale-95"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh Grid</span>
          </button>
        </div>
      </div>

      {/* Alert Banner */}
      {statusMessage && (
        <div
          className={`p-4 rounded-xl flex items-center justify-between shadow-md transition-all ${
            statusMessage.type === 'error'
              ? 'bg-rose-50 border border-rose-200 text-rose-800 dark:bg-rose-950/70 dark:border-rose-900 dark:text-rose-200'
              : statusMessage.type === 'warning'
              ? 'bg-amber-50 border border-amber-200 text-amber-800 dark:bg-amber-950/70 dark:border-amber-900 dark:text-amber-200'
              : 'bg-emerald-50 border border-emerald-200 text-emerald-800 dark:bg-emerald-950/70 dark:border-emerald-900 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center space-x-3">
            {statusMessage.type === 'error' ? (
              <AlertTriangle className="w-5 h-5 flex-shrink-0" />
            ) : statusMessage.type === 'warning' ? (
              <Ban className="w-5 h-5 flex-shrink-0" />
            ) : (
              <CheckCircle2 className="w-5 h-5 flex-shrink-0" />
            )}
            <span className="text-sm font-medium">{statusMessage.text}</span>
          </div>
          <button onClick={() => setStatusMessage(null)} className="p-1 hover:opacity-75">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Metrics Summary Cards - Fresh Green Theme */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs hover:border-green-300 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Total Grid Orders</span>
            <div className="p-2 bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-400 rounded-lg">
              <Package className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 text-2xl font-black text-slate-800 dark:text-slate-100">{totalCount}</div>
          <span className="text-[11px] text-slate-500">From sales_orders table</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs hover:border-green-300 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Assigned Orders</span>
            <div className="p-2 bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 rounded-lg">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 text-2xl font-black text-emerald-600 dark:text-emerald-400">{assignedCount}</div>
          <span className="text-[11px] text-slate-500">deliveryStatus = PACKING</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs hover:border-green-300 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Pending Assignment</span>
            <div className="p-2 bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 rounded-lg">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 text-2xl font-black text-amber-600 dark:text-amber-400">{pendingCount}</div>
          <span className="text-[11px] text-slate-500">deliveryStatus = NOT_STARTED</span>
        </div>

        <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs hover:border-green-300 transition-all">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Assignment Restricted</span>
            <div className="p-2 bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-400 rounded-lg">
              <Ban className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-2 text-2xl font-black text-rose-600 dark:text-rose-400">{restrictedCount}</div>
          <span className="text-[11px] text-rose-500 font-medium">deliveryStatus = COMPLETED / RETURNED</span>
        </div>
      </div>

      {/* Filter and Search Controls */}
      <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs space-y-4">
        <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
          <div className="relative flex-1">
            <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              placeholder="Search by Order #, Customer Name, Mobile, or Product..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && fetchOrders()}
              className="w-full pl-10 pr-4 py-2.5 bg-slate-50 dark:bg-slate-800/80 border border-green-200 dark:border-slate-700 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-green-500 transition-all"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setAssignmentStatusFilter('ALL')}
              className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                assignmentStatusFilter === 'ALL'
                  ? 'bg-green-600 text-white font-semibold shadow-sm'
                  : 'bg-green-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-green-100 dark:hover:bg-slate-700 border border-green-200 dark:border-slate-700'
              }`}
            >
              All Records
            </button>
            <button
              onClick={() => setAssignmentStatusFilter('UNASSIGNED')}
              className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                assignmentStatusFilter === 'UNASSIGNED'
                  ? 'bg-amber-600 text-white font-semibold shadow-sm'
                  : 'bg-amber-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-amber-100 dark:hover:bg-slate-700 border border-amber-200 dark:border-slate-700'
              }`}
            >
              Pending Assignment
            </button>
            <button
              onClick={() => setAssignmentStatusFilter('ASSIGNED')}
              className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                assignmentStatusFilter === 'ASSIGNED'
                  ? 'bg-emerald-600 text-white font-semibold shadow-sm'
                  : 'bg-emerald-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-emerald-100 dark:hover:bg-slate-700 border border-emerald-200 dark:border-slate-700'
              }`}
            >
              Assigned
            </button>
            <button
              onClick={() => setAssignmentStatusFilter('RESTRICTED')}
              className={`px-3.5 py-1.5 text-xs font-bold rounded-xl transition-all ${
                assignmentStatusFilter === 'RESTRICTED'
                  ? 'bg-rose-600 text-white font-semibold shadow-sm'
                  : 'bg-rose-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-rose-100 dark:hover:bg-slate-700 border border-rose-200 dark:border-slate-700'
              }`}
            >
              Restricted (Completed/Returned)
            </button>
          </div>
        </div>

        {/* Secondary Detailed Inputs */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-green-100 dark:border-slate-800">
          <div>
            <label className="text-[11px] font-semibold text-slate-500 uppercase">Customer Name</label>
            <input
              type="text"
              placeholder="Filter customer..."
              value={customerNameFilter}
              onChange={(e) => setCustomerNameFilter(e.target.value)}
              className="mt-1 w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-green-200 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-green-500 outline-none"
            />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-500 uppercase">Mobile Number</label>
            <input
              type="text"
              placeholder="Filter mobile..."
              value={mobileFilter}
              onChange={(e) => setMobileFilter(e.target.value)}
              className="mt-1 w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-green-200 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-green-500 outline-none"
            />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-500 uppercase">Item Name</label>
            <input
              type="text"
              placeholder="Filter product..."
              value={itemNameFilter}
              onChange={(e) => setItemNameFilter(e.target.value)}
              className="mt-1 w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-green-200 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-green-500 outline-none"
            />
          </div>
          <div>
            <label className="text-[11px] font-semibold text-slate-500 uppercase">Order Date</label>
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="mt-1 w-full px-3 py-1.5 bg-slate-50 dark:bg-slate-800/80 border border-green-200 dark:border-slate-700 rounded-lg text-xs focus:ring-2 focus:ring-green-500 outline-none"
            />
          </div>
        </div>

        <div className="flex justify-end pt-1">
          <button
            onClick={() => {
              setSearchQuery('');
              setCustomerNameFilter('');
              setMobileFilter('');
              setItemNameFilter('');
              setDateFilter('');
              setPage(1);
              fetchOrders();
            }}
            className="text-xs text-green-700 dark:text-green-400 font-semibold hover:underline"
          >
            Clear Filters
          </button>
        </div>
      </div>

      {/* Main Data Grid */}
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-green-200 dark:border-green-900/40 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-green-50/70 dark:bg-slate-800/80 border-b border-green-200 dark:border-slate-700 text-xs font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider">
                <th className="py-4 px-4">Sales Order #</th>
                <th className="py-4 px-4">Date</th>
                <th className="py-4 px-4">Customer Name</th>
                <th className="py-4 px-4">Mobile No</th>
                <th className="py-4 px-4">Delivery Status</th>
                <th className="py-4 px-4 text-right">Actions</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-green-100 dark:divide-slate-800 text-sm">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <div className="flex flex-col items-center justify-center space-y-3">
                      <RefreshCw className="w-8 h-8 animate-spin text-green-600" />
                      <span className="text-sm">Populating records from sales_orders tables...</span>
                    </div>
                  </td>
                </tr>
              ) : filteredOrders.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <div className="flex flex-col items-center justify-center space-y-2">
                      <Package className="w-10 h-10 text-slate-300 dark:text-slate-700" />
                      <span className="font-semibold text-slate-600 dark:text-slate-400">No sales orders found</span>
                      <span className="text-xs text-slate-400">Try adjusting your filters or search criteria.</span>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredOrders.map((order) => {
                  const assignmentStatus = getOrderAssignmentStatus(order);
                  const isRestricted = isDeliveryStatusRestricted(order.deliveryStatus);
                  const prods = order.products || [];

                  const assignedOwners = Array.from(
                    new Set(
                      (order.brandAssignments || [])
                        .map((b: any) => b.brandOwnerName)
                        .filter((name: string) => name && name !== '-- Select Brand Owner --')
                    )
                  );

                  const stateName = (order as any).customerState || (order as any).shippingState || (order as any).state || (order as any).customerAddress?.state || 'N/A';
                  const mobileNum = order.customerMobile || (order as any).customerPhone || (order as any).mobile || 'N/A';

                  const isAssigned = assignmentStatus === 'ASSIGNED';
                  const isButtonDisabled = isRowAssignOwnerDisabled(order, savedOrderIds);

                  return (
                    <tr
                      key={order.id}
                      className={`transition-colors ${
                        isAssigned
                          ? 'bg-[#B9EBFF] hover:bg-[#A5E3FC] text-slate-900 dark:bg-[#B9EBFF] dark:text-slate-900'
                          : isRestricted
                          ? 'bg-slate-50/40 dark:bg-slate-900/40'
                          : 'hover:bg-green-50/40 dark:hover:bg-slate-800/50'
                      }`}
                    >
                      {/* 1. Sales Order # */}
                      <td className="py-3 px-4 whitespace-nowrap text-xs font-normal font-mono text-slate-800 dark:text-slate-200">
                        {order.orderNumber || order.id}
                      </td>

                      {/* 2. Date */}
                      <td className="py-3 px-4 whitespace-nowrap text-xs font-normal text-slate-700 dark:text-slate-300">
                        {order.createdAt ? new Date(order.createdAt).toLocaleDateString() : 'N/A'}
                      </td>

                      {/* 3. Customer Name */}
                      <td className="py-3 px-4 whitespace-nowrap text-xs font-normal text-slate-800 dark:text-slate-200">
                        {order.customerName || 'Customer'}
                      </td>

                      {/* 4. Mobile No */}
                      <td className="py-3 px-4 whitespace-nowrap text-xs font-normal text-slate-700 dark:text-slate-300 font-mono">
                        {mobileNum}
                      </td>

                     

                      {/* 5. Delivery Status */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-normal ${getDeliveryStatusBadgeClass(
                            order.deliveryStatus
                          )}`}
                        >
                          {order.deliveryStatus || 'Pending'}
                        </span>
                        {isRestricted && (
                          <div className="text-[10px] font-normal text-rose-600 dark:text-rose-400 mt-0.5 flex items-center space-x-1">
                            <Ban className="w-3 h-3" />
                            <span>Restricted</span>
                          </div>
                        )}
                      </td>

                      {/* 6. Actions */}
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => openAssignmentModal(order)}
                            disabled={isButtonDisabled}
                            title={
                              isRestricted
                                ? "Data validation restricted: Orders with deliveryStatus COMPLETED or RETURNED cannot be assigned."
                                : isAssigned
                                ? "Brand owner assignment already saved for this order."
                                : "Assign Brand Owner for items"
                            }
                            className={`px-3 py-1.5 rounded-xl text-xs font-normal transition-all duration-200 inline-flex items-center space-x-1.5 shadow-xs ${
                              isButtonDisabled
                                ? 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed dark:bg-slate-800 dark:text-slate-600 dark:border-slate-700'
                                : 'bg-green-600 hover:bg-green-700 text-white shadow-green-600/20 active:scale-95 cursor-pointer'
                            }`}
                          >
                            <Building2 className="w-3.5 h-3.5" />
                            <span>{isRestricted ? 'Restricted' : 'Assign Owner'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setViewOrder(order)}
                            title="View full order, delivery address, and contact details"
                            className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 dark:text-slate-200 dark:border-slate-700 inline-flex items-center space-x-1 transition-all cursor-pointer active:scale-95"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>View</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handlePrintOrderDetails(order)}
                            title="Print full order details including delivery address and contact phone number"
                            className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 dark:bg-indigo-950/60 dark:hover:bg-indigo-900/60 dark:text-indigo-200 dark:border-indigo-800 inline-flex items-center space-x-1 transition-all cursor-pointer active:scale-95"
                          >
                            <Printer className="w-3.5 h-3.5" />
                            <span>Print</span>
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

        {/* Pagination Footer */}
        <div className="p-4 bg-green-50/50 dark:bg-slate-800/50 border-t border-green-200 dark:border-slate-700 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
          <div className="flex flex-wrap items-center gap-3">
            <div>
              Showing <span className="font-semibold text-slate-900 dark:text-slate-100">{filteredOrders.length}</span> of{' '}
              <span className="font-semibold text-slate-900 dark:text-slate-100">{totalCount}</span> sales order records
            </div>

            {/* Records per page option (Maximum 30 Nos) */}
            <div className="flex items-center space-x-1.5 border-l border-green-200 dark:border-slate-700 pl-3">
              <label htmlFor="records-per-page-select" className="text-xs font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
                Records per page:
              </label>
              <select
                id="records-per-page-select"
                value={limit}
                onChange={(e) => {
                  const selectedLimit = Math.min(30, Math.max(1, Number(e.target.value) || 10));
                  setLimit(selectedLimit);
                  setPage(1);
                }}
                className="px-2.5 py-1 bg-white dark:bg-slate-800 border border-green-200 dark:border-slate-700 rounded-lg text-xs font-semibold text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-green-500 cursor-pointer"
              >
                <option value={5}>5</option>
                <option value={10}>10</option>
                <option value={15}>15</option>
                <option value={20}>20</option>
                <option value={25}>25</option>
                <option value={30}>30 (Max)</option>
              </select>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="p-2 bg-white dark:bg-slate-800 border border-green-200 dark:border-slate-700 rounded-lg disabled:opacity-50 font-semibold hover:bg-green-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="font-semibold">
              Page {page} of {paginationInfo.totalPages || 1}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(paginationInfo.totalPages || 1, p + 1))}
              disabled={page >= (paginationInfo.totalPages || 1)}
              className="p-2 bg-white dark:bg-slate-800 border border-green-200 dark:border-slate-700 rounded-lg disabled:opacity-50 font-semibold hover:bg-green-50 dark:hover:bg-slate-700 transition-colors cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Brand Owner Assignment Modal */}
      {isModalOpen && selectedOrder && (() => {
        const totalProductsCount = selectedOrder.products?.length || 0;
        const assignedProductsCount = brandAssignments.filter(
          (a) => a.brandOwnerId && a.brandOwnerName && a.brandOwnerName !== '-- Select Brand Owner --'
        ).length;
        const modalDeliveryStatus = assignedProductsCount > 0 || selectedOrder.deliveryStatus === 'PACKING' ? 'PACKING' : selectedOrder.deliveryStatus;

        return (
          <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-4xl w-full border border-green-200 dark:border-slate-800 shadow-2xl overflow-hidden my-8">
              {/* Modal Header */}
              <div className="p-5 bg-gradient-to-r from-green-900 to-emerald-950 text-white flex items-center justify-between">
                <div>
                  <h3 className="text-lg font-bold">Assign Brand Owners</h3>
                  <p className="text-xs text-green-100/90">
                    Sales Order #: <span className="font-mono text-emerald-300 font-semibold">{selectedOrder.orderNumber || selectedOrder.id}</span>
                  </p>
                </div>
                <button
                  onClick={() => setIsModalOpen(false)}
                  className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-white/10"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Modal Body */}
              <div className="p-6 space-y-6 max-h-[70vh] overflow-y-auto">
                {/* Order Metadata */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 p-3.5 bg-green-50/60 dark:bg-slate-800/60 rounded-xl border border-green-200 dark:border-slate-700 text-xs">
                  <div>
                    <span className="text-slate-500 font-semibold block">Customer</span>
                    <span className="font-bold text-slate-800 dark:text-slate-200">{selectedOrder.customerName}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 font-semibold block">Total Amount</span>
                    <span className="font-bold text-slate-800 dark:text-slate-200">₹{selectedOrder.totalValue?.toLocaleString()}</span>
                  </div>
                  <div>
                    <span className="text-slate-500 font-semibold block">Delivery Status</span>
                    <span className={`font-bold uppercase ${isDeliveryStatusRestricted(modalDeliveryStatus) ? 'text-rose-600' : modalDeliveryStatus === 'PACKING' ? 'text-green-600 dark:text-green-400' : 'text-emerald-600'}`}>
                      {modalDeliveryStatus}
                    </span>
                  </div>
                </div>

                {/* Data Validation Check Warning */}
                {isDeliveryStatusRestricted(selectedOrder.deliveryStatus) ? (
                  <div className="p-4 bg-rose-50 dark:bg-rose-950/70 border border-rose-300 dark:border-rose-900 text-rose-800 dark:text-rose-200 rounded-xl text-xs flex items-start space-x-3">
                    <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5 text-rose-600" />
                    <div>
                      <span className="font-bold block text-sm">Data Validation Restriction Active</span>
                      <span>
                        Brand Owner Assignment is strictly prohibited for orders where deliveryStatus is COMPLETED or RETURNED.
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wider flex items-center justify-between">
                      <span>Order Products ({selectedOrder.products?.length || 0})</span>
                      <span className="text-[11px] text-green-700 dark:text-green-400 font-normal">Select owner for each item</span>
                    </div>

                    {modalDetailsLoading ? (
                      <div className="py-8 text-center text-slate-400">
                        <RefreshCw className="w-6 h-6 animate-spin mx-auto text-green-600 mb-2" />
                        <span className="text-xs">Loading item details...</span>
                      </div>
                    ) : (
                      <div className="overflow-x-auto border border-green-200 dark:border-slate-700 rounded-xl shadow-2xs">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="bg-green-50/80 dark:bg-slate-800/80 border-b border-green-200 dark:border-slate-700 text-[11px] font-bold text-slate-600 dark:text-slate-300 uppercase tracking-wider">
                              <th className="py-3 px-3">Product Details</th>
                              <th className="py-3 px-3 text-center">Qty</th>
                              <th className="py-3 px-3">Select Brand Owner</th>
                              <th className="py-3 px-3">Brand Owner Email</th>
                              <th className="py-3 px-3">Brand Owner WhatsApp</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-green-100 dark:divide-slate-800">
                            {(selectedOrder.products || []).map((prod: any, idx: number) => {
                              const currentAssignment: any = brandAssignments[idx] || {};
                              const pName = prod.productName || prod.name || `Product #${idx + 1}`;

                              return (
                                <tr key={idx} className="hover:bg-green-50/40 dark:hover:bg-slate-800/50 transition-colors">
                                  {/* 1. Product Details */}
                                  <td className="py-3 px-3 font-medium text-slate-900 dark:text-slate-100">
                                    <div className="font-semibold text-slate-800 dark:text-slate-200">{pName}</div>
                                    {(prod.productId || prod.sku) && (
                                      <div className="text-[10px] text-slate-400 font-mono">
                                        ID: {prod.productId || prod.sku}
                                      </div>
                                    )}
                                  </td>

                                  {/* 2. Qty */}
                                  <td className="py-3 px-3 text-center font-bold text-slate-800 dark:text-slate-200 whitespace-nowrap">
                                    {prod.quantity || prod.qty || 1}
                                  </td>

                                  {/* 3. Select Brand Owner */}
                                  <td className="py-3 px-3 min-w-[190px]">
                                    <select
                                      value={currentAssignment.brandOwnerId || ''}
                                      onChange={(e) => handleItemBrandOwnerSelect(idx, e.target.value)}
                                      className="w-full px-2.5 py-1.5 bg-white dark:bg-slate-900 border border-green-200 dark:border-slate-600 rounded-lg text-xs font-medium focus:ring-2 focus:ring-green-500 outline-none cursor-pointer"
                                    >
                                      <option value="">-- Select Brand Owner --</option>
                                      {brandOwnersList.map((bo) => (
                                        <option key={bo.id} value={bo.id}>
                                          {bo.name} {bo.contactPerson ? `(${bo.contactPerson})` : ''}
                                        </option>
                                      ))}
                                    </select>
                                  </td>

                                  {/* 4. Brand Owner Email */}
                                  <td className="py-3 px-3 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                    {currentAssignment.contactEmail ? (
                                      <span className="text-xs font-normal">{currentAssignment.contactEmail}</span>
                                    ) : (
                                      <span className="text-slate-400 italic text-xs">N/A</span>
                                    )}
                                  </td>

                                  {/* 5. Brand Owner WhatsApp */}
                                  <td className="py-3 px-3 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                    {currentAssignment.whatsappNo || currentAssignment.contactMobile ? (
                                      <span className="text-xs font-mono">{currentAssignment.whatsappNo || currentAssignment.contactMobile}</span>
                                    ) : (
                                      <span className="text-slate-400 italic text-xs">N/A</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="p-5 bg-green-50/60 dark:bg-slate-800/80 border-t border-green-200 dark:border-slate-700 flex items-center justify-end space-x-3">
                <button
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2.5 bg-[#fafafa] text-slate-700 border border-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-700 rounded-xl text-xs font-semibold transition-colors"
                >
                  Cancel
                </button>

                {!isDeliveryStatusRestricted(selectedOrder.deliveryStatus) && (
                  <button
                    onClick={handleSaveAssignments}
                    disabled={submitting}
                    className="px-5 py-2.5 bg-green-600 hover:bg-green-700 text-white rounded-xl text-xs font-bold shadow-md transition-all flex items-center space-x-2 disabled:opacity-50"
                  >
                    {submitting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                    <span>Save Brand Owner Assignment</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* View Full Order & Delivery Details Modal */}
      {viewOrder && (() => {
        const details = resolveOrderDeliveryDetails(viewOrder);
        const items = Array.isArray(viewOrder.products) ? viewOrder.products : [];

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-green-200 dark:border-slate-700 shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
              {/* Header */}
              <div className="px-6 py-4 bg-gradient-to-r from-emerald-800 via-green-900 to-emerald-950 text-white flex items-center justify-between">
                <div>
                  <h2 className="text-lg font-bold flex items-center gap-2">
                    <Package className="w-5 h-5 text-emerald-300" />
                    <span>Order Details — {viewOrder.orderNumber || viewOrder.id}</span>
                  </h2>
                  <p className="text-xs text-green-100/80 mt-0.5">
                    Placed on {viewOrder.createdAt ? new Date(viewOrder.createdAt).toLocaleString() : 'N/A'}
                    {viewOrder.invoiceId ? ` • Invoice: ${viewOrder.invoiceId}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setViewOrder(null)}
                  className="p-2 rounded-lg hover:bg-white/15 text-white transition-colors cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Body */}
              <div className="p-6 overflow-y-auto space-y-5 text-sm">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Delivery Address & Contact Phone Card */}
                  <div className="p-4 rounded-xl border border-emerald-200 bg-emerald-50/40 dark:bg-slate-800/70 dark:border-slate-700 space-y-2">
                    <h3 className="text-xs font-black uppercase tracking-wider text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5 border-b border-emerald-200/70 dark:border-slate-700 pb-1.5">
                      <MapPin className="w-4 h-4" />
                      <span>Delivery Address &amp; Contact Info</span>
                    </h3>
                    <div className="text-xs space-y-1.5">
                      <div>
                        <span className="font-bold text-slate-600 dark:text-slate-400">Customer Name: </span>
                        <span className="font-bold text-slate-900 dark:text-white">{details.recipientName}</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Phone className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                        <span className="font-bold text-slate-600 dark:text-slate-400">Contact Phone: </span>
                        <span className="font-mono font-bold text-slate-900 dark:text-white text-sm">
                          {details.contactPhone}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Mail className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
                        <span className="font-bold text-slate-600 dark:text-slate-400">Email: </span>
                        <span className="text-slate-800 dark:text-slate-200">{details.contactEmail}</span>
                      </div>
                      <div className="pt-1.5 border-t border-emerald-200/50 dark:border-slate-700">
                        <div className="font-bold text-slate-600 dark:text-slate-400 mb-0.5">Delivery Address:</div>
                        <div className="text-slate-900 dark:text-slate-100 whitespace-pre-line">
                          {details.addressLine || details.fullDeliveryAddress}
                        </div>
                        {(details.city || details.district) && (
                          <div className="text-slate-700 dark:text-slate-300 mt-0.5">
                            <span className="font-semibold">City / District:</span>{' '}
                            {[details.city, details.district].filter(Boolean).join(', ')}
                          </div>
                        )}
                        {(details.state || details.pincode) && (
                          <div className="text-slate-700 dark:text-slate-300 mt-0.5">
                            <span className="font-semibold">State / PIN:</span>{' '}
                            {[details.state, details.pincode ? `PIN: ${details.pincode}` : '']
                              .filter(Boolean)
                              .join(' - ')}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Order & Brand Owner Summary Card */}
                  <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 dark:bg-slate-800/70 dark:border-slate-700 space-y-2">
                    <h3 className="text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-300 flex items-center gap-1.5 border-b border-slate-200 dark:border-slate-700 pb-1.5">
                      <Building2 className="w-4 h-4 text-emerald-700" />
                      <span>Order &amp; Brand Owner Summary</span>
                    </h3>
                    <div className="text-xs space-y-1.5">
                      <div className="flex justify-between">
                        <span className="text-slate-500">Delivery Status:</span>
                        <span className="font-bold text-slate-900 dark:text-white">{viewOrder.deliveryStatus || 'Pending'}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500">Payment Status:</span>
                        <span className="font-bold text-slate-900 dark:text-white">
                          {viewOrder.paymentStatus || 'N/A'}
                          {viewOrder.paymentMethod ? ` (${viewOrder.paymentMethod})` : ''}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500">Assigned Brand Owner(s):</span>
                        <span className="font-bold text-emerald-800 dark:text-emerald-300 text-right">
                          {details.assignedOwners.length > 0 ? details.assignedOwners.join(', ') : 'Unassigned'}
                        </span>
                      </div>
                      {(viewOrder.salesPlatform || viewOrder.salesChannel) && (
                        <div className="flex justify-between">
                          <span className="text-slate-500">Sales Channel:</span>
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            {viewOrder.salesPlatform || viewOrder.salesChannel}
                          </span>
                        </div>
                      )}
                      {viewOrder.courierAgency && (
                        <div className="flex justify-between">
                          <span className="text-slate-500">Courier Agency:</span>
                          <span className="font-semibold text-slate-800 dark:text-slate-200">{viewOrder.courierAgency}</span>
                        </div>
                      )}
                      {viewOrder.pickupDate && (
                        <div className="flex justify-between">
                          <span className="text-slate-500">Pickup Date:</span>
                          <span className="font-semibold text-slate-800 dark:text-slate-200">{viewOrder.pickupDate}</span>
                        </div>
                      )}
                      <div className="flex justify-between pt-2 border-t border-slate-200 dark:border-slate-700 text-sm">
                        <span className="font-bold text-slate-700 dark:text-slate-200">Grand Total:</span>
                        <span className="font-black text-emerald-700 dark:text-emerald-400">
                          ₹{Number(viewOrder.totalValue || 0).toFixed(2)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Items Table */}
                <div className="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden">
                  <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-xs font-black uppercase tracking-wider text-slate-700 dark:text-slate-200">
                    Ordered Items ({items.length})
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-50/70 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-700 text-slate-500 uppercase text-[11px]">
                          <th className="py-2.5 px-3">#</th>
                          <th className="py-2.5 px-3">Product</th>
                          <th className="py-2.5 px-3">Brand Owner</th>
                          <th className="py-2.5 px-3 text-center">Qty</th>
                          <th className="py-2.5 px-3 text-right">Unit Price</th>
                          <th className="py-2.5 px-3 text-right">Line Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {items.map((item: any, idx: number) => {
                          const qty = Number(item.quantity || item.qty || 1);
                          const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
                          const lineTotal = Number(item.gstInclusiveAmount ?? item.total ?? unitPrice * qty);
                          const matchedAssignment = (viewOrder.brandAssignments || []).find(
                            (a: any) =>
                              a.productId === item.productId ||
                              a.orderItemId === (item.id || item.orderItemId || `item_${idx}`)
                          );
                          const ownerLabel =
                            matchedAssignment?.brandOwnerName ||
                            item.brandOwner ||
                            details.assignedOwners.join(', ') ||
                            'Unassigned';

                          return (
                            <tr key={idx} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                              <td className="py-2.5 px-3 text-slate-500">{idx + 1}</td>
                              <td className="py-2.5 px-3">
                                <div className="font-bold text-slate-900 dark:text-white">
                                  {item.productName || item.name || 'Product'}
                                </div>
                                {(item.packingSize || item.brand) && (
                                  <div className="text-[11px] text-slate-500">
                                    {[item.packingSize, item.unit, item.brand].filter(Boolean).join(' • ')}
                                  </div>
                                )}
                              </td>
                              <td className="py-2.5 px-3 font-medium text-slate-700 dark:text-slate-300">{ownerLabel}</td>
                              <td className="py-2.5 px-3 text-center font-bold">{qty}</td>
                              <td className="py-2.5 px-3 text-right font-mono">₹{unitPrice.toFixed(2)}</td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900 dark:text-white">
                                ₹{lineTotal.toFixed(2)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* Footer */}
              <div className="px-6 py-4 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-700 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => handlePrintOrderDetails(viewOrder)}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-sm inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>Print Full Details</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewOrder(null)}
                  className="px-4 py-2 bg-white text-slate-700 border border-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 rounded-xl text-xs font-semibold cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
