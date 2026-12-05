import { missing } from '../rules.js';
import type { State } from '../storage/journal.js';
import { reservedById } from './funding.js';
import { invoiceKey, latestAttempt, workById } from './work.js';
import { byCase, signedOffer } from '../referrals/case.js';
import { slotById } from '../appointments/calendar.js';

export function paymentDetail(state: State, receipt: string) {
    const link = state.receipts[receipt] ?? missing('receipt_missing', '没有查到该付款回单');
    const [caseId, invoiceId] = link.split('/');
    const record = byCase(state.cases, caseId);
    const delivery = workById(state.work, caseId);
    const settlement = reservedById(state.ledger, caseId);
    const offer = signedOffer(record);
    const oldSlot = slotById(state.calendar, offer.slotId);
    const invoice = delivery.invoices.find(item => invoiceKey(delivery, item.id) === link
        && item.status === 'approved' && item.receipt === receipt);
    if (!invoice) {
        throw new Error('回单索引与实际核销凭证不符');
    }
    // 每张回单对应一笔 spend 流水；分段交接下同一原额度可能有多笔归属不同机构的核销。
    const spendEntry = state.ledger.entries.find(entry => entry.link === caseId
        && entry.kind === 'spend' && entry.reason === receipt);
    if (!spendEntry || spendEntry.amount !== invoice.amount) {
        throw new Error('回单索引与实际核销凭证不符');
    }
    const billedEvidence = new Set(invoice.evidence);
    const milestones = delivery.stages.flatMap(stage => {
        const latest = latestAttempt(stage);
        if (!latest || latest.decision !== 'accepted' || !billedEvidence.has(latest.evidence)) {
            return [];
        }
        return [{
            stage: stage.stage,
            priceLimit: stage.amount,
            evidence: latest.evidence,
            providedAt: latest.recordedAt,
            acceptedAt: latest.decidedAt,
            providerId: latest.providerId ?? offer.providerId,
        }];
    });
    if (milestones.length !== billedEvidence.size) {
        throw new Error('已核销事项与企业验收凭证不符');
    }
    const handover = invoice.handoverId ? state.handovers[invoice.handoverId] : undefined;
    const executingProvider = invoice.providerId ?? offer.providerId;
    const serviceSlot = handover?.slotId ? slotById(state.calendar, handover.slotId) : oldSlot;
    const accreditation = handover?.eligibility ?? offer.eligibility;
    const releasedTotal = state.ledger.entries
        .filter(entry => entry.link === caseId && entry.kind === 'release')
        .reduce((sum, entry) => sum + entry.amount, 0);
    return {
        receipt,
        programme: settlement.programId,
        referralId: caseId,
        invoiceId,
        enterprise: record.enterpriseId,
        executingProvider,
        originalProvider: offer.providerId,
        handoverId: invoice.handoverId ?? handover?.id,
        segmented: Boolean(handover || invoice.providerId && invoice.providerId !== offer.providerId),
        scope: record.capability,
        accreditation,
        serviceDate: { start: serviceSlot.start, end: serviceSlot.end },
        acceptedQuote: offer.quote,
        paid: invoice.amount,
        commitmentPaid: settlement.paid,
        commitmentCommitted: settlement.committed,
        remainingReleased: releasedTotal,
        paidAt: invoice.decidedAt ?? settlement.closedAt,
        milestones,
    };
}
