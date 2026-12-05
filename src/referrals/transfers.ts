import { addMinutes, cap, conflict, keyFor, yearOf, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import * as handover from './handover.js';
import type { State } from '../storage/journal.js';

export interface OfferInput {
    id: string;
    slotId: string;
    minutesHeld: number;
    scope: work.ScopeLine[];
}

function holdKey(record: referrals.Case, offer: { id: string }): string {
    return keyFor(record.id, offer.id);
}

function release(
    state: State,
    record: referrals.Case,
    offer: referrals.Offer,
    now: Instant,
    cause: string,
): void {
    const expired = now >= offer.expiresAt;
    const reason = expired ? '确认期限届满' : cause;
    referrals.resolveOffer(offer, expired ? 'expired' : 'withdrawn', now, reason);
    calendar.release(state.calendar, holdKey(record, offer), now, reason);
}

export function issue(
    state: State,
    record: referrals.Case,
    provider: catalog.Provider,
    input: OfferInput,
    now: Instant,
): referrals.Offer {
    referrals.requireLooking(record, now);
    if (handover.revocationForProvider(state, provider.id, now)) {
        conflict('revocation_effective', '该机构的资质撤销已生效，不能再承接新的邀约');
    }
    const result = referrals.eligibilityFor(record, provider, state.calendar, input.slotId);
    if (!result) {
        conflict('candidate_ineligible', '该机构的资质或服务时段无法覆盖请求');
    }
    const quote = work.validateScope(input.scope);
    const slot = calendar.slotById(state.calendar, input.slotId);
    const { programId } = funding.quoteFunding(state.ledger, record.district, yearOf(slot.start), record.enterpriseId, quote);
    const offer: referrals.Offer = {
        id: input.id,
        providerId: provider.id,
        slotId: slot.id,
        fundingId: programId,
        scope: input.scope,
        quote,
        eligibility: result,
        offeredAt: now,
        expiresAt: addMinutes(now, input.minutesHeld),
        status: 'held',
    };
    referrals.addOffer(record, offer, now);
    calendar.occupy(state.calendar, slot.id, holdKey(record, offer), record.id, offer.expiresAt, now);
    return offer;
}

export function revoke(state: State, record: referrals.Case, offer: referrals.Offer, now: Instant, reason: string) {
    release(state, record, offer, now, reason);
    return offer;
}

export function accept(state: State, record: referrals.Case, offer: referrals.Offer, now: Instant) {
    const provider = catalog.byProvider(state.providers, offer.providerId);
    const eligibility = referrals.eligibilityFor(record, provider, state.calendar, offer.slotId);
    if (!eligibility || eligibility.accreditationId !== offer.eligibility.accreditationId) {
        conflict('offer_evidence_changed', '该机构的资质已变化，请重新办理邀约');
    }
    referrals.ensureNoOverlap(state.cases, record, state.calendar, offer.slotId);
    referrals.sign(record, offer, now);
    calendar.confirm(state.calendar, holdKey(record, offer), now);
    funding.reserve(state.ledger, record.id, offer.fundingId, record.enterpriseId, offer.quote, now);
    const slot = calendar.slotById(state.calendar, offer.slotId);
    state.work[record.id] = work.openWork(record.id, slot.start, offer.scope);
    for (const alternative of record.offers.filter(item => item.status === 'held')) {
        release(state, record, alternative, now, '企业已确认另一邀约');
    }
    return {
        referral: record,
        appointment: calendar.holdById(state.calendar, holdKey(record, offer)),
        work: state.work[record.id],
    };
}

export function updateProviderOffers(state: State, provider: catalog.Provider, now: Instant): string[] {
    const released: string[] = [];
    for (const record of Object.values(state.cases)) {
        for (const offer of record.offers.filter(item => item.providerId === provider.id && item.status === 'held')) {
            const next = referrals.eligibilityFor(record, provider, state.calendar, offer.slotId);
            if (!next || next.accreditationId !== offer.eligibility.accreditationId || offer.expiresAt <= now) {
                release(state, record, offer, now, '机构服务资质变更');
                released.push(holdKey(record, offer));
            }
        }
    }
    return released.sort();
}

export function shutSlot(state: State, id: string, now: Instant, reason: string) {
    const slot = calendar.closeSlot(state.calendar, id, now, reason);
    const released: string[] = [];
    for (const record of Object.values(state.cases)) {
        for (const offer of record.offers.filter(item => item.slotId === id && item.status === 'held')) {
            release(state, record, offer, now, reason);
            released.push(holdKey(record, offer));
        }
    }
    return { slot, released: released.sort() };
}

export function expire(state: State, now: Instant) {
    const offers: string[] = [];
    const referralsClosed: string[] = [];
    const revocationSweep = handover.processRevocations(state, now);
    for (const record of Object.values(state.cases)) {
        if (record.status !== 'looking') {
            continue;
        }
        for (const offer of record.offers.filter(item => item.status === 'held' && item.expiresAt <= now)) {
            release(state, record, offer, now, '确认期限届满');
            offers.push(holdKey(record, offer));
        }
        if (record.openUntil <= now) {
            referrals.endCase(record, now, '预约服务窗口已结束');
            referralsClosed.push(record.id);
        }
    }
    return {
        offers: offers.sort(),
        referralsClosed: referralsClosed.sort(),
        revocationsApplied: revocationSweep.applied,
        revocationOffersReleased: revocationSweep.releasedOffers,
        handoverRequired: revocationSweep.affectedReferrals,
    };
}

export function attend(state: State, record: referrals.Case, now: Instant) {
    referrals.canAttend(record);
    const handoverRecord = handover.activeHandoverForRecord(state, record);
    if (handoverRecord && handoverRecord.kind === 'reschedule' && handoverRecord.holdId) {
        // 未到场改期交接：由接手机构在新时段登记出席，旧占位已在确认交接时释放。
        const hold = calendar.holdById(state.calendar, handoverRecord.holdId);
        const slot = calendar.slotById(state.calendar, hold.slotId);
        if (now < slot.start) {
            conflict('cannot_attend', '只可在已确认的服务时段开始后登记履约');
        }
        if (now >= slot.end) {
            conflict('slot_ended', '登记出席须在约定时段内完成');
        }
        calendar.fulfill(state.calendar, handoverRecord.holdId, now);
        referrals.startCase(record);
        return record;
    }
    const offer = referrals.signedOffer(record);
    const slot = calendar.slotById(state.calendar, offer.slotId);
    if (now >= slot.end) {
        conflict('slot_ended', '登记出席须在约定时段内完成');
    }
    const revocation = handover.revocationForProvider(state, offer.providerId, now);
    if (revocation && handover.needsHandover(handover.boundaryOf(slot, revocation.effectiveAt))
        && !handover.activeHandoverForRecord(state, record)) {
        conflict('handover_required', '该预约时段跨过资质撤销生效时点或在其后开始，须先完成分段交接');
    }
    calendar.fulfill(state.calendar, holdKey(record, offer), now);
    referrals.startCase(record);
    return record;
}

export function terminate(state: State, record: referrals.Case, reason: string, now: Instant) {
    switch (record.status) {
        case 'looking':
            for (const offer of record.offers.filter(item => item.status === 'held')) {
                release(state, record, offer, now, reason);
            }
            break;
        case 'booked': {
            const activeHandover = handover.activeHandoverForRecord(state, record);
            const activeHoldId = activeHandover?.kind === 'reschedule' && activeHandover.holdId
                ? activeHandover.holdId
                : holdKey(record, referrals.signedOffer(record));
            calendar.release(state.calendar, activeHoldId, now, reason);
            work.closeWork(work.workById(state.work, record.id), now, reason);
            funding.discard(state.ledger, record.id, now, reason);
            break;
        }
        case 'in_service': {
            const delivery = work.closeWork(work.workById(state.work, record.id), now, reason);
            if (!work.invoiceable(delivery).maximum) {
                funding.discard(state.ledger, record.id, now, reason);
            } else if (delivery.invoices.some(invoice => invoice.status === 'approved')) {
                // 交接分段核销后提前结束：原机构已结算部分保留归属，释放接手后不会再履约的余额。
                funding.releaseUnspent(state.ledger, record.id, now, reason);
            }
            break;
        }
    }
    referrals.endCase(record, now, reason);
    return record;
}

export function finishInvoice(
    state: State,
    record: referrals.Case,
    id: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    now: Instant,
) {
    const delivery = work.workById(state.work, record.id);
    if (receipt && state.receipts[receipt]) {
        conflict('receipt_used', '该付款回单已用于另一笔结算');
    }
    if (decision === 'declined' && receipt) {
        cap('unexpected_receipt', '退回请款不登记付款回单');
    }
    const invoice = work.decideInvoice(delivery, id, decision, note, receipt, now);
    if (invoice.status === 'approved' && invoice.receipt) {
        state.receipts[invoice.receipt] = work.invoiceKey(delivery, invoice.id);
        const billedEvidence = new Set(
            delivery.invoices.filter(item => item.status === 'approved').flatMap(item => item.evidence),
        );
        const acceptedEvidence = work.invoiceable(delivery).evidence;
        const coverageComplete = acceptedEvidence.every(evidence => billedEvidence.has(evidence));
        if (coverageComplete) {
            // 最后一笔：核销本笔并释放原额度剩余，整个转介单结清。
            funding.settleFinal(state.ledger, record.id, invoice.amount, now, invoice.receipt, invoice.providerId);
            work.settleWork(delivery, now);
            referrals.settleCase(record, now);
        } else {
            // 交接分段核销：本机构只结算自己已验收的部分，原额度继续保障剩余履约。
            funding.spendPortion(state.ledger, record.id, invoice.amount, now, invoice.receipt, invoice.providerId);
        }
    }
    return invoice;
}
