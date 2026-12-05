import { allow, forbidden, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import * as handover from './handover.js';
import type { State } from '../storage/journal.js';

export function readable(record: referrals.Case, actor: Actor, state?: State) {
    if (actor.role === 'enterprise' && actor.id !== record.enterpriseId) {
        forbidden();
    }
    if (actor.role === 'provider') {
        const isOfferParty = record.offers.some(offer => offer.providerId === actor.id);
        const isHandoverParty = Boolean(state && handover.handoversForRecord(state, record.id)
            .some(item => item.toProviderId === actor.id || item.fromProviderId === actor.id));
        if (!isOfferParty && !isHandoverParty) {
            forbidden();
        }
    }
}

export function referralView(state: State, record: referrals.Case, actor: Actor, now: Instant) {
    readable(record, actor, state);
    const status = referrals.caseStatus(record, now);
    const onlyOwn = actor.role === 'provider'
        ? status.offers.filter(offer => offer.providerId === actor.id)
        : status.offers;
    const appointed = record.offers.find(offer => offer.id === record.acceptedOffer);
    const visibleAppointment = appointed && (actor.role !== 'provider' || appointed.providerId === actor.id);
    const activeHandover = handover.activeHandoverForRecord(state, record);
    const delivery = visibleAppointment ? state.work[record.id] : (activeHandover && actor.role === 'provider' && activeHandover.toProviderId === actor.id
        ? state.work[record.id]
        : undefined);
    const handovers = handover.handoversForRecord(state, record.id)
        .map(item => handover.handoverDetail(state, item));
    const revocation = appointed
        ? handover.revocationForProvider(state, appointed.providerId, now)
        : undefined;
    const showBalance = actor.role !== 'provider';
    return {
        ...status,
        acceptedOffer: visibleAppointment ? appointed.id : undefined,
        offers: onlyOwn,
        appointment: visibleAppointment ? calendar.holdById(state.calendar, record.id + '/' + appointed!.id) : undefined,
        delivery: delivery ? work.workStatus(delivery, now) : undefined,
        funding: visibleAppointment && actor.role !== 'provider'
            ? funding.reservedById(state.ledger, record.id)
            : undefined,
        revocation: revocation ? {
            id: revocation.id,
            providerId: revocation.providerId,
            reason: revocation.reason,
            effectiveAt: revocation.effectiveAt,
            status: revocation.status,
            appliedAt: revocation.appliedAt,
        } : undefined,
        activeHandoverId: activeHandover?.id ?? record.activeHandoverId ?? undefined,
        handovers: actor.role === 'provider'
            ? handovers.filter(item => item.fromProviderId === actor.id || item.toProviderId === actor.id)
            : handovers,
        handover: activeHandover && (actor.role !== 'provider' || activeHandover.toProviderId === actor.id || activeHandover.fromProviderId === actor.id)
            ? handover.handoverDetail(state, activeHandover)
            : undefined,
        balance: showBalance ? handover.handoverBalance(state, record, activeHandover) : undefined,
    };
}

export function pendingWork(state: State, actor: Actor, now: Instant, district?: string) {
    allow(actor, 'desk', 'finance');
    const referralsWaiting: { id: string; district: string; expiresAt: Instant; offers: number }[] = [];
    const bookingsMissing: { id: string; provider: string; slotEnd: Instant }[] = [];
    const evidenceWaiting: { id: string; stage: string; evidence: string; reportedAt: Instant }[] = [];
    const milestonesLate: { id: string; stage: string; dueAt: Instant }[] = [];
    const invoicesWaiting: { id: string; invoice: string; filedAt: Instant; amount: number; program: string }[] = [];
    const handoversWaiting: {
        handover: string; referral: string; fromProvider: string; toProvider: string;
        kind: string; status: string; createdAt: Instant; expiresAt?: Instant; quote: number;
    }[] = [];
    const handoverRequired: {
        referral: string; provider: string; effectiveAt: Instant; boundary: string; status: string;
    }[] = [];
    for (const item of Object.values(state.handovers)) {
        const record = state.cases[item.referralId];
        if (district && (!record || record.district !== district)) {
            continue;
        }
        if (item.status === 'proposed') {
            handoversWaiting.push({
                handover: item.id, referral: item.referralId, fromProvider: item.fromProviderId,
                toProvider: item.toProviderId, kind: item.kind, status: item.status,
                createdAt: item.createdAt, expiresAt: item.offerExpiresAt, quote: item.quote,
            });
        }
    }
    for (const record of Object.values(state.cases)) {
        if (district && record.district !== district) {
            continue;
        }
        const delivery = state.work[record.id];
        if (record.status === 'looking' && record.openUntil > now) {
            referralsWaiting.push({
                id: record.id,
                district: record.district,
                expiresAt: record.openUntil,
                offers: record.offers.filter(offer => referrals.offerIsLive(offer, now)).length,
            });
        }
        if (record.status === 'booked') {
            const offer = referrals.signedOffer(record);
            const slot = calendar.slotById(state.calendar, offer.slotId);
            if (slot.end <= now) {
                bookingsMissing.push({ id: record.id, provider: offer.providerId, slotEnd: slot.end });
            }
        }
        // 撤销已生效、预约时段跨过界且尚无确认交接的记录需要办事员推动交接。
        const accepted = record.acceptedOffer ? record.offers.find(offer => offer.id === record.acceptedOffer) : undefined;
        if (accepted && (record.status === 'booked' || record.status === 'in_service')
            && !handover.activeHandoverForRecord(state, record)) {
            const revocation = handover.revocationForProvider(state, accepted.providerId, now);
            if (revocation) {
                const slot = calendar.slotById(state.calendar, accepted.slotId);
                const boundary = handover.boundaryOf(slot, revocation.effectiveAt);
                if (handover.needsHandover(boundary)) {
                    handoverRequired.push({
                        referral: record.id, provider: accepted.providerId, effectiveAt: revocation.effectiveAt,
                        boundary, status: record.status,
                    });
                }
            }
        }
        if (!delivery) {
            continue;
        }
        for (const stage of delivery.stages) {
            const latest = work.latestAttempt(stage);
            if (delivery.status === 'open' && latest && !latest.decision) {
                evidenceWaiting.push({ id: record.id, stage: stage.stage, evidence: latest.evidence, reportedAt: latest.recordedAt });
            }
            if (record.status === 'in_service' && stage.dueAt < now && latest?.decision !== 'accepted') {
                milestonesLate.push({ id: record.id, stage: stage.stage, dueAt: stage.dueAt });
            }
        }
        for (const invoice of delivery.invoices.filter(item => item.status === 'filed')) {
            invoicesWaiting.push({
                id: record.id,
                invoice: invoice.id,
                filedAt: invoice.filedAt,
                amount: invoice.amount,
                program: funding.reservedById(state.ledger, record.id).programId,
            });
        }
    }
    return {
        referralsWaiting: referralsWaiting.sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.id.localeCompare(b.id)),
        bookingsMissing: bookingsMissing.sort((a, b) => a.slotEnd.localeCompare(b.slotEnd) || a.id.localeCompare(b.id)),
        evidenceWaiting: evidenceWaiting.sort((a, b) => a.reportedAt.localeCompare(b.reportedAt) || a.id.localeCompare(b.id)),
        milestonesLate: milestonesLate.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id)),
        invoicesWaiting: invoicesWaiting.sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.id.localeCompare(b.id)),
        handoversWaiting: handoversWaiting.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.handover.localeCompare(b.handover)),
        handoverRequired: handoverRequired.sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt) || a.referral.localeCompare(b.referral)),
    };
}

export function reconcile(state: State, id: string) {
    const summary = funding.statement(state.ledger, id);
    const commitments = Object.values(state.ledger.encumbrances).filter(item => item.programId === id);
    const problems: { referral: string; code: string }[] = [];
    const entriesByReferral = new Map<string, funding.Entry[]>();
    for (const entry of summary.entries) {
        const group = entriesByReferral.get(entry.link) ?? [];
        group.push(entry);
        entriesByReferral.set(entry.link, group);
    }
    for (const commitment of commitments) {
        const entries = entriesByReferral.get(commitment.id) ?? [];
        const posted = entries.reduce((counts, entry) => {
            counts[entry.kind] += entry.amount;
            return counts;
        }, { reserve: 0, release: 0, spend: 0 });
        if (posted.reserve !== commitment.quote
            || posted.spend !== commitment.paid
            || posted.reserve - posted.release - posted.spend !== commitment.committed) {
            problems.push({ referral: commitment.id, code: 'ledger_unbalanced' });
        }
        const record = state.cases[commitment.id];
        if (!record || record.enterpriseId !== commitment.enterpriseId) {
            problems.push({ referral: commitment.id, code: 'owner_mismatch' });
            continue;
        }
        const delivery = state.work[record.id];
        const approvedInvoices = delivery?.invoices.filter(item => item.status === 'approved') ?? [];
        if (approvedInvoices.length) {
            const approvedTotal = approvedInvoices.reduce((sum, invoice) => sum + invoice.amount, 0);
            const receiptsOk = approvedInvoices.every(invoice => invoice.receipt
                && state.receipts[invoice.receipt] === work.invoiceKey(delivery!, invoice.id));
            const caseSettledOk = commitment.outcome !== 'settled' || record.status === 'settled';
            if (commitment.paid !== approvedTotal || !receiptsOk || !caseSettledOk) {
                problems.push({ referral: commitment.id, code: 'receipt_mismatch' });
            }
            // 同一张付款回单不得对应多笔核销（回单索引全局唯一，这里再核对金额归属）。
            const receipts = approvedInvoices.map(invoice => invoice.receipt).filter(Boolean);
            if (new Set(receipts).size !== receipts.length) {
                problems.push({ referral: commitment.id, code: 'duplicate_receipt' });
            }
        } else if (commitment.outcome === 'settled') {
            problems.push({ referral: commitment.id, code: 'receipt_mismatch' });
        }
        entriesByReferral.delete(commitment.id);
    }
    for (const referral of entriesByReferral.keys()) {
        problems.push({ referral, code: 'unknown_commitment' });
    }
    return { ...summary, commitments: commitments.length, balanced: !problems.length, problems };
}
