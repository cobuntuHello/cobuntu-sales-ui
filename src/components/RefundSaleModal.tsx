"use client";

/**
 * RefundSaleModal — the per-sale refund confirmation dialog used by
 * both event-management and product-management sales sections.
 *
 * Wires up:
 *   - eligibility display (in-window / past-escrow / already-refunded)
 *   - required reason field with 500-char limit
 *   - required bypassReason field + yellow warning banner when the
 *     sale is past ESCROW (i.e. host is refunding under their event's
 *     extended-mode refund policy)
 *   - confirm → POST /api/communities/:tag/sales/:saleId/refund
 *   - granular error messages (409 PAID_OUT, 409 POLICY_BLOCKED, 409
 *     ALREADY_REFUNDED, 400 BYPASS_REASON_REQUIRED, generic 5xx)
 *
 * The modal is intentionally controlled (open + onClose passed in by
 * the parent) so the parent owns the "which sale is being refunded"
 * state and can sequence modals + drawers without internal state
 * leaking between renders.
 *
 * Eligibility model (post feat/configurable-event-refund-policy):
 *   - payoutStatus = ESCROW   → standard refund, no bypassReason
 *   - payoutStatus = ELIGIBLE → bypass refund, bypassReason required.
 *                               Banner explains the buyer self-service
 *                               window has passed and the next payout
 *                               cycle is on the line.
 *   - payoutStatus = PAID     → blocked. The parent shouldn't open the
 *                               modal for these (the row renders a
 *                               disabled "Paid out — refund from Stripe"
 *                               pill instead). Defence-in-depth here.
 *   - payoutStatus = BLOCKED  → blocked. Support-only territory.
 */

import React, { useState, useEffect } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import type { SaleRow } from "../types";
import { salesBaseUrl, useSalesUiConfig } from "../config";

export interface RefundSaleModalProps {
    sale: SaleRow | null;
    communityTag: string;
    open: boolean;
    onClose: () => void;
    /** Called with the saleId after a successful refund. The parent
     * should refresh its sales list / KPI cards in response. */
    onRefunded?: (saleId: string) => void;
}

type SubmitState =
    | { kind: "idle" }
    | { kind: "submitting" }
    | { kind: "error"; message: string; code?: string };

const MAX_REASON_LEN = 500;

function formatCurrency(amountCents: number, currency: string, locale: string): string {
    try {
        return new Intl.NumberFormat(locale, {
            style: "currency",
            currency: currency.toUpperCase(),
        }).format(amountCents / 100);
    } catch {
        return `${(amountCents / 100).toFixed(2)} ${currency.toUpperCase()}`;
    }
}

function buyerLabel(sale: SaleRow): string {
    const name = sale.buyer?.name?.trim();
    if (name) return sale.buyerEmail ? `${name} <${sale.buyerEmail}>` : name;
    return sale.buyerEmail ?? sale.buyer?.usertag ?? "Unknown buyer";
}

interface EligibilityState {
    eligible: boolean;
    /** True iff payoutStatus is ELIGIBLE — host is bypassing the
     *  default refund window via their event's extended-mode policy. */
    isBypass: boolean;
    /** Surfaces when eligible=false; ignored when eligible=true. */
    reason?: string;
}

function computeEligibility(sale: SaleRow | null): EligibilityState {
    if (!sale) return { eligible: false, isBypass: false, reason: "No sale selected" };
    if (sale.refundStatus === "FULL") {
        return { eligible: false, isBypass: false, reason: "This sale has already been fully refunded." };
    }
    if (sale.refundStatus === "DISPUTED") {
        return { eligible: false, isBypass: false, reason: "This sale is under dispute. Refunds are blocked while a dispute is open." };
    }
    if (sale.payoutStatus === "PAID") {
        return {
            eligible: false,
            isBypass: false,
            reason: "Already paid out to your community's Stripe account. Issue the refund from your Stripe dashboard.",
        };
    }
    // payoutStatus = ESCROW, HOLD, or ELIGIBLE — all still hold the money in
    // Cobuntu's balance (nothing paid out), so a plain refund is always safe.
    // ESCROW is within the refund window (no bypass). HOLD + ELIGIBLE are
    // past the window, so they refund as a bypass: ELIGIBLE only succeeds when
    // the event's refundPolicy.mode = 'extended' (the BE otherwise returns 409
    // POLICY_BLOCKED). We let the buyer through here (no FE-side policy
    // knowledge needed) so the parent can pre-open the modal for any allowed
    // combination.
    const isBypass = sale.payoutStatus !== "ESCROW";
    return { eligible: true, isBypass };
}

export function RefundSaleModal(props: RefundSaleModalProps): React.ReactElement | null {
    const { sale, communityTag, open, onClose, onRefunded } = props;
    const config = useSalesUiConfig();

    const [reason, setReason] = useState("");
    const [bypassReason, setBypassReason] = useState("");
    const [submitState, setSubmitState] = useState<SubmitState>({ kind: "idle" });

    // Reset form when the modal opens for a different sale.
    useEffect(() => {
        if (open) {
            setReason("");
            setBypassReason("");
            setSubmitState({ kind: "idle" });
        }
    }, [open, sale?.id]);

    if (!sale) return null;

    const eligibility = computeEligibility(sale);
    const trimmedReason = reason.trim();
    const trimmedBypassReason = bypassReason.trim();
    const reasonValid = trimmedReason.length > 0 && trimmedReason.length <= MAX_REASON_LEN;
    const bypassReasonValid = !eligibility.isBypass
        || (trimmedBypassReason.length > 0 && trimmedBypassReason.length <= MAX_REASON_LEN);
    const canSubmit = eligibility.eligible && reasonValid && bypassReasonValid && submitState.kind !== "submitting";

    async function handleConfirm(): Promise<void> {
        if (!canSubmit || !sale) return;
        setSubmitState({ kind: "submitting" });

        try {
            const auth = await config.getAuthHeaders();
            const body: { reason: string; bypassReason?: string } = { reason: trimmedReason };
            if (eligibility.isBypass) {
                body.bypassReason = trimmedBypassReason;
            }
            const res = await fetch(
                `${salesBaseUrl(config, communityTag)}/${sale.id}/refund`,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json", ...auth },
                    body: JSON.stringify(body),
                },
            );

            if (res.ok) {
                onRefunded?.(sale.id);
                onClose();
                return;
            }

            // Granular error surfacing for known 4xx codes.
            let errBody: { error?: string; code?: string } = {};
            try { errBody = await res.json(); } catch { /* response had no JSON body */ }
            const message = errBody.error
                ?? (res.status === 401 ? "Not authorized."
                  : res.status === 403 ? "You do not have permission to refund this sale."
                  : res.status === 404 ? "Sale not found."
                  : res.status === 409 ? "This sale cannot be refunded right now."
                  : "Refund failed. Please try again.");
            setSubmitState({ kind: "error", message, code: errBody.code });
        } catch (err: any) {
            setSubmitState({
                kind: "error",
                message: err?.message || "Network error. Please try again.",
            });
        }
    }

    const grossDisplay = formatCurrency(sale.grossAmount, sale.currency, config.locale ?? "en-US");

    const busy = submitState.kind === "submitting";
    const fieldClass = "mt-1.5 block w-full h-[72px] resize-none rounded-[10px] border border-zinc-200 px-3 py-2.5 text-[13.5px] font-normal text-zinc-900 outline-none focus:border-zinc-400 disabled:bg-zinc-50";

    return (
        <Dialog.Root open={open} onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
            <Dialog.Portal>
                <Dialog.Overlay data-window-dim="" data-testid="refund-modal-overlay" className="fixed inset-0 z-[100] bg-black/40" />
                <Dialog.Content
                    data-window=""
                    data-testid="refund-modal-content"
                    className="fixed left-1/2 top-1/2 z-[101] w-[calc(100%-2rem)] max-w-[400px] max-h-[calc(100dvh-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl bg-white shadow-2xl outline-none"
                >
                    {/* Header: the icon in a grey well, title over the line, X at the top right. */}
                    <div className="flex items-start gap-3 px-5 pt-5">
                        <span
                            aria-hidden="true"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-zinc-600"
                            style={{ background: "color-mix(in srgb, currentColor 10%, transparent)" }}
                        >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
                            </svg>
                        </span>
                        <div className="min-w-0 flex-1 self-center">
                            <Dialog.Title className="text-[15px] font-semibold leading-snug text-zinc-900">Refund this sale?</Dialog.Title>
                            <Dialog.Description className="mt-0.5 text-[12.5px] leading-snug text-zinc-500">
                                The buyer will be refunded the full amount and notified by email.
                                This action cannot be undone.
                            </Dialog.Description>
                        </div>
                        <Dialog.Close asChild>
                            <button
                                type="button"
                                aria-label="Close"
                                disabled={busy}
                                className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-zinc-100 text-zinc-500 cursor-pointer hover:bg-zinc-200 disabled:opacity-40"
                            >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                                </svg>
                            </button>
                        </Dialog.Close>
                    </div>

                    <div className="px-5 pt-4 pb-4">
                        <dl data-testid="refund-modal-summary" className="rounded-xl border border-zinc-200 divide-y divide-zinc-100 overflow-hidden">
                            <div className="flex items-center justify-between gap-3.5 px-4 py-3">
                                <dt className="text-[13px] text-zinc-500 shrink-0">Buyer</dt>
                                <dd data-testid="refund-modal-buyer" className="m-0 min-w-0 truncate text-right text-sm font-medium text-zinc-900">{buyerLabel(sale)}</dd>
                            </div>
                            <div className="flex items-center justify-between gap-3.5 px-4 py-3">
                                <dt className="text-[13px] text-zinc-500 shrink-0">Amount</dt>
                                <dd data-testid="refund-modal-amount" className="m-0 text-right text-sm font-semibold text-zinc-900 tabular-nums">{grossDisplay}</dd>
                            </div>
                            <div className="flex items-center justify-between gap-3.5 px-4 py-3">
                                <dt className="text-[13px] text-zinc-500 shrink-0">Status</dt>
                                <dd data-testid="refund-modal-eligibility" className="m-0 min-w-0 text-right text-[13px] text-zinc-700">
                                    {eligibility.eligible ? "Eligible for refund" : eligibility.reason}
                                </dd>
                            </div>
                        </dl>

                        {eligibility.isBypass ? (
                            <div role="alert" data-testid="refund-modal-bypass-banner" className="mt-3.5 rounded-xl bg-zinc-50 px-4 py-3 text-[12.5px] leading-relaxed text-zinc-600">
                                <strong className="font-semibold text-zinc-900">Past the standard refund window.</strong>{" "}
                                By refunding, you'll reduce your community's next payout by {grossDisplay}.
                                Refunds aren't available once the payout has been sent to your account.
                                At that point, issue refunds directly from your Stripe dashboard.
                            </div>
                        ) : null}

                        <label htmlFor="refund-reason" className="mt-3.5 block text-[13px] font-medium text-zinc-900">
                            <span className="flex items-baseline justify-between gap-3">
                                <span>Reason <span aria-hidden="true">*</span></span>
                                <span data-testid="refund-modal-reason-counter" aria-live="polite" className="text-[11.5px] font-normal text-zinc-400 tabular-nums">
                                    {trimmedReason.length}/{MAX_REASON_LEN}
                                </span>
                            </span>
                            <textarea
                                id="refund-reason"
                                data-testid="refund-modal-reason"
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                                disabled={!eligibility.eligible || busy}
                                maxLength={MAX_REASON_LEN}
                                placeholder="e.g. Buyer reported product damaged on arrival"
                                required
                                className={fieldClass}
                            />
                        </label>

                        {eligibility.isBypass ? (
                            <label htmlFor="refund-bypass-reason" className="mt-3.5 block text-[13px] font-medium text-zinc-900">
                                <span className="flex items-baseline justify-between gap-3">
                                    <span>Why are you refunding past the standard window? <span aria-hidden="true">*</span></span>
                                    <span data-testid="refund-modal-bypass-reason-counter" aria-live="polite" className="text-[11.5px] font-normal text-zinc-400 tabular-nums">
                                        {trimmedBypassReason.length}/{MAX_REASON_LEN}
                                    </span>
                                </span>
                                <textarea
                                    id="refund-bypass-reason"
                                    data-testid="refund-modal-bypass-reason"
                                    value={bypassReason}
                                    onChange={(e) => setBypassReason(e.target.value)}
                                    disabled={busy}
                                    maxLength={MAX_REASON_LEN}
                                    placeholder="e.g. Buyer was a no-show; offered goodwill refund the morning after"
                                    required
                                    className={fieldClass}
                                />
                            </label>
                        ) : null}

                        {submitState.kind === "error" ? (
                            <div role="alert" data-testid="refund-modal-error" data-error-code={submitState.code ?? ""} className="mt-3 text-[12.5px] leading-relaxed text-red-600">
                                {submitState.message}
                            </div>
                        ) : null}
                    </div>

                    {/* Footer: every button on the right; Cancel a muted fill, never a bare word. */}
                    <div data-testid="refund-modal-actions" className="flex justify-end gap-2.5 border-t border-zinc-100 px-5 py-4">
                        <button
                            type="button"
                            data-testid="refund-modal-cancel"
                            onClick={onClose}
                            disabled={busy}
                            className="inline-flex h-10 items-center justify-center rounded-[10px] bg-zinc-100 px-4 text-[13px] font-medium text-zinc-900 cursor-pointer hover:bg-zinc-200 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            Cancel
                        </button>
                        <button
                            type="button"
                            data-testid="refund-modal-confirm"
                            onClick={handleConfirm}
                            disabled={!canSubmit}
                            className="inline-flex h-10 items-center justify-center rounded-[10px] px-5 text-[13px] font-semibold text-white cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
                            style={{ background: "var(--brand-color, #18181b)" }}
                        >
                            {busy ? "Refunding…" : "Issue refund"}
                        </button>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
