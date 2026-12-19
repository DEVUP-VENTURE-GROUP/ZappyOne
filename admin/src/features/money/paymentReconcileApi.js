import { api } from '@shared/services/api';
import { adminApiPath } from '@shared/config/admin';

/**
 * Payment-linked wallet top-up reconciliation endpoint. Kept in admin/ so it
 * stays isolated from shared ServicePro changes while inheriting auth & tags.
 */
export const paymentReconcileApi = api.injectEndpoints({
  endpoints: (b) => ({
    adminReconcileWalletTopup: b.mutation({
      query: ({ cfOrderId, notes }) => ({
        url: adminApiPath(`/payments/${cfOrderId}/reconcile-wallet`),
        method: 'POST',
        body: { notes },
      }),
      invalidatesTags: ['Payments'],
    }),
  }),
});

export const { useAdminReconcileWalletTopupMutation } = paymentReconcileApi;
