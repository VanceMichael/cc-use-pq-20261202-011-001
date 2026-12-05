import { randomUUID } from 'node:crypto';
import { addMinutes, cap, conflict, forbidden, keyFor, missing, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from './case.js';
import type { State } from '../storage/journal.js';

/**
 * 资质撤销与分段交接。
 *
 * 以撤销生效时间 R 为界，把一笔已确认预约的时段 [start, end) 分成三段：
 * - before：end <= R，时段完全落在撤销前，原机构照常办理；
 * - crossing：start < R < end，时段跨过生效时点，必须交接；
 * - after：start >= R，时段在生效之后才开始，必须交接。
 *
 * 交接单记录原机构（证据与已验收归属）与接手机构（剩余履约）之间的责任切分，
 * 资金始终挂在原转介单的同一额度承诺上，不允许重复请款。
 */

export type SlotBoundary = 'before' | 'crossing' | 'after';

export function boundaryOf(slot: { start: Instant; end: Instant }, effectiveAt: Instant): SlotBoundary {
    if (slot.end <= effectiveAt) {
        return 'before';
    }
    if (slot.start >= effectiveAt) {
        return 'after';
    }
    return 'crossing';
}

export function needsHandover(boundary: SlotBoundary): boolean {
    return boundary !== 'before';
}

export interface Revocation {
    id: string;
    providerId: string;
    reason: string;
    effectiveAt: Instant;
    accreditationId?: string;
    createdAt: Instant;
    registeredBy: Actor;
    status: 'scheduled' | 'effective';
    appliedAt?: Instant;
}

export type HandoverKind = 'reschedule' | 'continue';
export type HandoverStatus = 'proposed' | 'confirmed' | 'declined' | 'cancelled';
export type SegmentState = 'accepted_old' | 'returned' | 'pending' | 'none';

export interface HandoverLine {
    stage: work.StageName;
    amount: number;
    withinHours: number;
}

export interface HandoverSegment {
    stage: work.StageName;
    /** 原报价中该阶段的金额，是该事项的费用上限 */
    amount: number;
    ownerProviderId: string;
    state: SegmentState;
    evidence?: string;
}

export interface Handover {
    id: string;
    referralId: string;
    fromProviderId: string;
    toProviderId: string;
    revocationId: string;
    effectiveAt: Instant;
    boundary: SlotBoundary;
    kind: HandoverKind;
    status: HandoverStatus;
    reason: string;
    createdAt: Instant;
    createdBy: Actor;
    quote: number;
    scope: HandoverLine[];
    /** 未到场改新时段时，接手机构的新时段与占位 */
    slotId?: string;
    holdId?: string;
    offerExpiresAt?: Instant;
    /** 发起交接时接手机构对新时段/服务窗口的资质依据快照 */
    eligibility?: catalog.Eligibility;
    confirmedAt?: Instant;
    confirmedBy?: string;
    declinedAt?: Instant;
    declineReason?: string;
    cancelledAt?: Instant;
    cancelReason?: string;
    segments: HandoverSegment[];
}

export interface RevocationInput {
    id?: string;
    effectiveAt: Instant;
    reason: string;
    accreditationId?: string;
}

export interface CreateHandoverInput {
    id: string;
    toProviderId: string;
    revocationId?: string;
    reason?: string;
    slotId?: string;
    scope?: HandoverLine[];
    minutesHeld?: number;
}

export function handoverHoldId(referralId: string, handoverId: string): string {
    return keyFor(referralId, 'handover', handoverId);
}

export function activeHandoverForRecord(state: State, record: referrals.Case): Handover | undefined {
    if (record.activeHandoverId) {
        const linked = state.handovers[record.activeHandoverId];
        if (linked && linked.status === 'confirmed' && linked.referralId === record.id) {
            return linked;
        }
    }
    return Object.values(state.handovers)
        .filter(item => item.referralId === record.id && item.status === 'confirmed')
        .sort((a, b) => (b.confirmedAt ?? '').localeCompare(a.confirmedAt ?? '') || b.id.localeCompare(a.id))[0];
}

export function handoversForRecord(state: State, recordId: string): Handover[] {
    return Object.values(state.handovers)
        .filter(item => item.referralId === recordId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function handoverById(state: State, id: string): Handover {
    return state.handovers[id] ?? missing('handover_missing', '没有查到该交接单');
}

/** 某机构在指定时刻已经生效的撤销决定（懒生效：时钟到达生效时间即视为生效）。 */
export function revocationForProvider(state: State, providerId: string, at: Instant): Revocation | undefined {
    return Object.values(state.revocations)
        .filter(item => item.providerId === providerId && item.effectiveAt <= at)
        .sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt) || b.id.localeCompare(a.id))[0];
}

export function revocationById(state: State, id: string): Revocation {
    return state.revocations[id] ?? missing('revocation_missing', '没有查到该资质撤销决定');
}

export function registerRevocation(
    state: State,
    providerId: string,
    input: RevocationInput,
    now: Instant,
    actor: Actor,
): Revocation {
    const provider = catalog.byProvider(state.providers, providerId);
    if (input.accreditationId && !provider.accreditations.some(item => item.id === input.accreditationId)) {
        cap('revocation_accreditation_missing', '撤销决定指向的资质证号不在该机构名录中');
    }
    const id = input.id ?? ('rev-' + randomUUID().replace(/-/g, ''));
    if (state.revocations[id]) {
        conflict('revocation_exists', '该撤销决定编号已使用');
    }
    // 一律先登记为 scheduled；由 processRevocations 按生效时间落盘，
    // 这样登记时已到生效时点的撤销也会在同一办理内完成释放与分界标注。
    const revocation: Revocation = {
        id,
        providerId,
        reason: input.reason,
        effectiveAt: input.effectiveAt,
        ...(input.accreditationId ? { accreditationId: input.accreditationId } : {}),
        createdAt: now,
        registeredBy: actor,
        status: 'scheduled',
    };
    state.revocations[id] = revocation;
    return revocation;
}

export interface RevocationSweepResult {
    applied: string[];
    releasedOffers: string[];
    affectedReferrals: string[];
}

/** 落盘处理所有到达生效时间的撤销：置为生效、释放未接受邀约、标出需交接的预约。 */
export function processRevocations(state: State, now: Instant): RevocationSweepResult {
    const applied: string[] = [];
    const releasedOffers: string[] = [];
    const affected = new Set<string>();
    for (const revocation of Object.values(state.revocations)) {
        if (revocation.status !== 'scheduled' || revocation.effectiveAt > now) {
            continue;
        }
        revocation.status = 'effective';
        revocation.appliedAt = now;
        applied.push(revocation.id);
        const covers = (offer: referrals.Offer): boolean =>
            !revocation.accreditationId || offer.eligibility.accreditationId === revocation.accreditationId;
        for (const record of Object.values(state.cases)) {
            for (const offer of record.offers.filter(item => item.providerId === revocation.providerId && item.status === 'held' && covers(item))) {
                const expired = now >= offer.expiresAt;
                referrals.resolveOffer(offer, expired ? 'expired' : 'withdrawn', now, '资质撤销生效，尚未接受的邀约释放名额');
                calendar.release(state.calendar, keyFor(record.id, offer.id), now, '资质撤销生效');
                releasedOffers.push(keyFor(record.id, offer.id));
            }
            const accepted = record.acceptedOffer ? record.offers.find(item => item.id === record.acceptedOffer) : undefined;
            if (!accepted || accepted.providerId !== revocation.providerId || !covers(accepted)) {
                continue;
            }
            if (record.status === 'settled' || record.status === 'cancelled') {
                continue;
            }
            const slot = calendar.slotById(state.calendar, accepted.slotId);
            if (needsHandover(boundaryOf(slot, revocation.effectiveAt))) {
                affected.add(record.id);
            }
        }
    }
    return {
        applied: applied.sort(),
        releasedOffers: releasedOffers.sort(),
        affectedReferrals: [...affected].sort(),
    };
}

function resolveRevocation(state: State, providerId: string, revocationId: string | undefined): Revocation {
    if (revocationId) {
        const revocation = revocationById(state, revocationId);
        if (revocation.providerId !== providerId) {
            conflict('revocation_provider_mismatch', '撤销决定不属于原预约机构');
        }
        return revocation;
    }
    const revocation = Object.values(state.revocations)
        .filter(item => item.providerId === providerId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
    if (!revocation) {
        missing('revocation_missing', '原机构没有资质撤销决定，无法发起分段交接');
    }
    return revocation;
}

/** 已被原机构企业验收锁定的阶段金额合计（原机构已赚取、接手报价不得挤占的部分）。 */
export function acceptedByOriginal(state: State, record: referrals.Case, originalProviderId: string): number {
    const delivery = state.work[record.id];
    if (!delivery) {
        return 0;
    }
    return work.billableForProvider(delivery, originalProviderId, originalProviderId).reduce((sum, item) => sum + item.price, 0);
}

function validateHandoverScope(
    lines: HandoverLine[],
    transferable: Set<work.StageName>,
    delivery: work.Work,
): number {
    if (!lines.length) {
        cap('handover_scope_empty', '交接报价须列出接手机构承担的阶段');
    }
    const seen = new Set<work.StageName>();
    let total = 0;
    let previousIndex = -1;
    let previousHours = 0;
    for (const line of lines) {
        const index = work.stageNames.indexOf(line.stage);
        if (index < 0) {
            cap('scope_stage_order', '交接阶段须为启动、评估、交接之一');
        }
        if (seen.has(line.stage)) {
            cap('handover_scope_duplicate', '交接报价中的阶段不可重复');
        }
        seen.add(line.stage);
        if (!transferable.has(line.stage)) {
            cap('handover_stage_locked', `阶段「${line.stage}」已由原机构验收或不在移交范围，不能重复交接`);
        }
        const canonical = delivery.stages.find(stage => stage.stage === line.stage);
        if (canonical && line.amount > canonical.amount) {
            cap('handover_stage_amount', '接手阶段报价不得高于原约定的该阶段金额');
        }
        if (index <= previousIndex) {
            cap('scope_stage_order', '交接阶段应按启动、评估、交接的顺序排列');
        }
        if (line.withinHours <= previousHours) {
            cap('scope_due_order', '后续阶段的交付时限须晚于前一阶段');
        }
        previousIndex = index;
        previousHours = line.withinHours;
        total += line.amount;
    }
    return total;
}

function buildSegments(record: referrals.Case, delivery: work.Work, toProviderId: string): HandoverSegment[] {
    return delivery.stages.map(stage => {
        const latest = work.latestAttempt(stage);
        if (latest?.decision === 'accepted') {
            return {
                stage: stage.stage, amount: stage.amount, ownerProviderId: latest.providerId ?? referrals.signedOffer(record).providerId,
                state: 'accepted_old', evidence: latest.evidence,
            };
        }
        if (latest?.decision === 'returned') {
            // 被退回的旧材料保留在原机构名下可追溯；补交责任移交接手机构。
            return { stage: stage.stage, amount: stage.amount, ownerProviderId: toProviderId, state: 'returned', evidence: latest.evidence };
        }
        if (latest) {
            return { stage: stage.stage, amount: stage.amount, ownerProviderId: referrals.signedOffer(record).providerId, state: 'pending', evidence: latest.evidence };
        }
        return { stage: stage.stage, amount: stage.amount, ownerProviderId: toProviderId, state: 'none' };
    });
}

export function createHandover(
    state: State,
    record: referrals.Case,
    input: CreateHandoverInput,
    now: Instant,
    actor: Actor,
): Handover {
    const originalOffer = referrals.signedOffer(record);
    const fromProviderId = originalOffer.providerId;
    const fromProvider = catalog.byProvider(state.providers, fromProviderId);
    const toProvider = catalog.byProvider(state.providers, input.toProviderId);
    if (toProvider.id === fromProvider.id) {
        cap('handover_same_provider', '接手机构必须是与原机构不同的合格机构');
    }
    if (revocationForProvider(state, toProvider.id, now)) {
        conflict('handover_successor_revoked', '接手机构的资质也已撤销，不能承接交接');
    }
    if (Object.values(state.handovers).some(item => item.referralId === record.id
        && (item.status === 'proposed' || item.status === 'confirmed'))) {
        conflict('handover_exists', '该转介单已有进行中或已确认的交接，请先处理原交接');
    }
    const revocation = resolveRevocation(state, fromProviderId, input.revocationId);
    const oldSlot = calendar.slotById(state.calendar, originalOffer.slotId);
    const boundary = boundaryOf(oldSlot, revocation.effectiveAt);
    const delivery = state.work[record.id] ?? work.openWork(record.id, oldSlot.start, originalOffer.scope);
    if (!state.work[record.id]) {
        state.work[record.id] = delivery;
    }
    const oldHold = state.calendar.holds[keyFor(record.id, originalOffer.id)];
    const arrived = record.status === 'in_service' || oldHold?.state === 'fulfilled';
    const kind: HandoverKind = input.slotId ? 'reschedule' : arrived ? 'continue' : 'reschedule';

    if (kind === 'reschedule' && !input.slotId) {
        cap('handover_slot_required', '尚未到场的预约交接须指定合格机构的新时段');
    }

    // 确定可移交阶段：所有最新状态不是「已接受」的阶段。
    const transferable = new Set<work.StageName>(
        delivery.stages
            .filter(stage => work.latestAttempt(stage)?.decision !== 'accepted')
            .map(stage => stage.stage),
    );

    let scope: HandoverLine[];
    if (input.scope && input.scope.length) {
        scope = input.scope.map(line => ({ ...line }));
    } else if (kind === 'continue') {
        scope = delivery.stages
            .filter(stage => transferable.has(stage.stage))
            .map(stage => ({ stage: stage.stage, amount: stage.amount, withinHours: stage.withinHours }));
    } else {
        cap('handover_scope_required', '改期交接须提供接手报价的阶段范围');
    }
    const quote = validateHandoverScope(scope, transferable, delivery);

    const earnedByOriginal = acceptedByOriginal(state, record, fromProviderId);
    const remainingPool = originalOffer.quote - earnedByOriginal;
    if (quote > remainingPool) {
        cap('handover_quote_exceeds', '接手报价不得挤占原机构已验收事项对应的额度，且不得超过原约定费用余额');
    }
    if (quote > record.maximumQuote) {
        cap('handover_quote_ceiling', '接手报价超出企业最初约定的费用上限');
    }

    const segments = buildSegments(record, delivery, toProvider.id);
    const handover: Handover = {
        id: input.id,
        referralId: record.id,
        fromProviderId,
        toProviderId: toProvider.id,
        revocationId: revocation.id,
        effectiveAt: revocation.effectiveAt,
        boundary,
        kind,
        status: 'proposed',
        reason: input.reason?.trim() || '资质撤销分段交接',
        createdAt: now,
        createdBy: actor,
        quote,
        scope,
        segments,
    };

    if (kind === 'reschedule') {
        const slot = calendar.slotById(state.calendar, input.slotId!);
        if (slot.providerId !== toProvider.id) {
            conflict('handover_slot_provider', '新时段不属于接手机构');
        }
        const eligibility = referrals.eligibilityFor(record, toProvider, state.calendar, slot.id);
        if (!eligibility) {
            conflict('handover_successor_ineligible', '接手机构的资质或新时段无法覆盖该请求');
        }
        referrals.ensureNoOverlap(state.cases, record, state.calendar, slot.id);
        const minutesHeld = input.minutesHeld ?? 120;
        const holdId = handoverHoldId(record.id, input.id);
        const expiresAt = addMinutes(now, minutesHeld);
        calendar.occupy(state.calendar, slot.id, holdId, record.id, expiresAt, now);
        handover.slotId = slot.id;
        handover.holdId = holdId;
        handover.offerExpiresAt = expiresAt;
        handover.eligibility = eligibility;
    } else {
        const eligibility = catalog.evidenceFor(toProvider, {
            district: record.district,
            capability: record.capability,
            from: oldSlot.start,
            to: oldSlot.end,
        });
        if (!eligibility) {
            conflict('handover_successor_ineligible', '接手机构在原服务时段内不具备有效资质');
        }
        handover.eligibility = eligibility;
    }

    state.handovers[handover.id] = handover;
    return handover;
}

export function confirmHandover(state: State, handover: Handover, now: Instant, actor: Actor): Handover {
    if (handover.status !== 'proposed') {
        conflict('handover_not_proposed', '该交接单已处理，不能重复确认');
    }
    if (handover.offerExpiresAt && now >= handover.offerExpiresAt) {
        conflict('handover_expired', '接手报价或新时段保留已过期，请重新发起交接');
    }
    const record = referrals.byCase(state.cases, handover.referralId);
    const toProvider = catalog.byProvider(state.providers, handover.toProviderId);
    if (revocationForProvider(state, toProvider.id, now)) {
        conflict('handover_successor_revoked', '接手机构资质已撤销，不能确认交接');
    }

    if (handover.kind === 'reschedule' && handover.slotId && handover.holdId) {
        const slot = calendar.slotById(state.calendar, handover.slotId);
        const eligibility = referrals.eligibilityFor(record, toProvider, state.calendar, slot.id);
        if (!eligibility || eligibility.accreditationId !== handover.eligibility?.accreditationId) {
            conflict('handover_evidence_changed', '接手机构资质或新时段已变化，请重新发起交接');
        }
        referrals.ensureNoOverlap(state.cases, record, state.calendar, slot.id);
        calendar.confirm(state.calendar, handover.holdId, now);
        // 旧的正式预约保留在原机构名下作为签约依据，但释放其时段承诺，改由交接新时段承接。
        const oldOffer = referrals.signedOffer(record);
        calendar.release(state.calendar, keyFor(record.id, oldOffer.id), now, '资质撤销分段交接：旧时段承诺由接手机构新时段替代');
        const delivery = state.work[record.id];
        if (delivery && delivery.status === 'open' && delivery.stages.every(stage => stage.attempts.length === 0)) {
            delivery.start = slot.start;
            for (const line of handover.scope) {
                const stage = delivery.stages.find(item => item.stage === line.stage);
                if (stage) {
                    stage.withinHours = line.withinHours;
                    stage.dueAt = addMinutes(slot.start, line.withinHours * 60);
                }
            }
        }
    }

    handover.status = 'confirmed';
    handover.confirmedAt = now;
    handover.confirmedBy = actor.id;
    record.activeHandoverId = handover.id;
    return handover;
}

export function declineHandover(state: State, handover: Handover, now: Instant, reason: string, actor: Actor): Handover {
    if (handover.status !== 'proposed') {
        conflict('handover_not_proposed', '该交接单已处理，不能重复拒绝');
    }
    handover.status = 'declined';
    handover.declinedAt = now;
    handover.declineReason = reason;
    if (handover.holdId) {
        calendar.release(state.calendar, handover.holdId, now, '企业拒绝接手，释放交接新时段');
    }
    return handover;
}

export function cancelHandover(state: State, handover: Handover, now: Instant, reason: string, actor: Actor): Handover {
    if (handover.status !== 'proposed') {
        conflict('handover_not_proposed', '只有待确认的交接单可以撤销');
    }
    handover.status = 'cancelled';
    handover.cancelledAt = now;
    handover.cancelReason = reason;
    if (handover.holdId) {
        calendar.release(state.calendar, handover.holdId, now, '办事员撤销交接安排，释放新时段');
    }
    return handover;
}

/**
 * 渠道办理权限：provider 角色只能是原预约机构，或已确认交接的接手机构。
 * 待确认/已拒绝的交接不授予任何交付权限。
 */
export function providerAuthority(state: State, record: referrals.Case, actor: Actor): { providerId: string; handover?: Handover } {
    if (actor.role !== 'provider') {
        forbidden();
    }
    const originalProviderId = referrals.signedOffer(record).providerId;
    if (actor.id === originalProviderId) {
        return { providerId: originalProviderId };
    }
    const handover = activeHandoverForRecord(state, record);
    if (handover && handover.toProviderId === actor.id) {
        return { providerId: actor.id, handover };
    }
    forbidden();
}

/** 报送阶段凭证前的责任与撤销时效校验。 */
export function authorizeStageReport(
    state: State,
    record: referrals.Case,
    actor: Actor,
    stageName: work.StageName,
    now: Instant,
): { providerId: string; handover?: Handover } {
    const authority = providerAuthority(state, record, actor);
    const delivery = work.workById(state.work, record.id);
    const stage = delivery.stages.find(item => item.stage === stageName) ?? missing('stage_missing', '没有该交付阶段');
    const handover = authority.handover ?? activeHandoverForRecord(state, record);
    const originalProviderId = referrals.signedOffer(record).providerId;

    if (authority.providerId !== originalProviderId && handover) {
        const latest = work.latestAttempt(stage);
        if (latest?.decision === 'accepted') {
            conflict('stage_already_accepted', '该阶段已由企业验收，不能重复报送');
        }
        return { providerId: authority.providerId, handover };
    }

    if (handover) {
        const latest = work.latestAttempt(stage);
        if (latest?.decision !== 'accepted') {
            conflict('handover_stage_transferred', '该阶段已移交接手机构，补交材料须由接手机构办理');
        }
    }
    const revocation = revocationForProvider(state, authority.providerId, now);
    if (revocation) {
        conflict('revocation_effective', '资质撤销已生效，原机构不能继续报送新交付，请先完成分段交接');
    }
    return { providerId: authority.providerId };
}

export interface HandoverBalance {
    programId?: string;
    outcome: string;
    originalQuote: number;
    committed: number;
    paidTotal: number;
    paidByOriginal: number;
    paidBySuccessor: number;
    acceptedByOriginal: number;
    acceptedBySuccessor: number;
    handoverQuote: number;
    successorCeiling: number;
    ledgerAvailable?: number;
}

export function handoverBalance(state: State, record: referrals.Case, handover?: Handover): HandoverBalance {
    const encumbrance = state.ledger.encumbrances[record.id];
    const delivery = state.work[record.id];
    const active = handover ?? activeHandoverForRecord(state, record);
    const originalProviderId = record.acceptedOffer ? referrals.signedOffer(record).providerId : undefined;
    const originalQuote = encumbrance?.quote
        ?? (record.acceptedOffer ? referrals.signedOffer(record).quote : 0);
    const acceptedOriginal = delivery && originalProviderId
        ? work.billableForProvider(delivery, originalProviderId, originalProviderId).reduce((sum, item) => sum + item.price, 0)
        : 0;
    const successorId = active?.toProviderId;
    const stagePrices = active ? Object.fromEntries(active.scope.map(line => [line.stage, line.amount])) as Partial<Record<work.StageName, number>> : undefined;
    const acceptedSuccessor = delivery && successorId
        ? work.billableForProvider(delivery, successorId, originalProviderId, stagePrices).reduce((sum, item) => sum + item.price, 0)
        : 0;
    const paidOriginal = encumbrance && originalProviderId ? fundingPaidByProvider(state, record.id, originalProviderId) : 0;
    const paidSuccessor = encumbrance && successorId ? fundingPaidByProvider(state, record.id, successorId) : 0;
    return {
        programId: encumbrance?.programId,
        outcome: encumbrance?.outcome ?? 'none',
        originalQuote,
        committed: encumbrance?.committed ?? 0,
        paidTotal: encumbrance?.paid ?? 0,
        paidByOriginal: paidOriginal,
        paidBySuccessor: paidSuccessor,
        acceptedByOriginal: acceptedOriginal,
        acceptedBySuccessor: acceptedSuccessor,
        handoverQuote: active?.quote ?? 0,
        successorCeiling: originalQuote - acceptedOriginal,
        ledgerAvailable: encumbrance
            ? funding.totals(state.ledger, encumbrance.programId, record.enterpriseId).available
            : undefined,
    };
}

function fundingPaidByProvider(state: State, id: string, providerId: string): number {
    return funding.paidByProvider(state.ledger, id, providerId);
}

function fundingTotalsAvailable(ledger: State['ledger'], programId: string, enterpriseId: string): number {
    return funding.totals(ledger, programId, enterpriseId).available;
}

/** 交接单的完整回读视图：前后机构、时段、证据责任与费用余额。 */
export function handoverDetail(state: State, handover: Handover): Record<string, unknown> {
    const record = referrals.byCase(state.cases, handover.referralId);
    const oldOffer = record.offers.find(item => item.id === record.acceptedOffer);
    const oldSlot = oldOffer ? calendar.slotById(state.calendar, oldOffer.slotId) : undefined;
    const newSlot = handover.slotId ? calendar.slotById(state.calendar, handover.slotId) : undefined;
    const oldHoldId = oldOffer ? keyFor(record.id, oldOffer.id) : undefined;
    const oldHold = oldHoldId ? state.calendar.holds[oldHoldId] : undefined;
    const newHold = handover.holdId ? state.calendar.holds[handover.holdId] : undefined;
    const revocation = state.revocations[handover.revocationId];
    return {
        ...handover,
        boundaryLabel: handover.boundary === 'before' ? '撤销前完全结束' : handover.boundary === 'crossing' ? '跨过撤销生效时点' : '撤销生效后开始',
        fromProvider: state.providers[handover.fromProviderId]
            ? { id: handover.fromProviderId, label: state.providers[handover.fromProviderId].label, status: state.providers[handover.fromProviderId].status }
            : { id: handover.fromProviderId },
        toProvider: state.providers[handover.toProviderId]
            ? { id: handover.toProviderId, label: state.providers[handover.toProviderId].label, status: state.providers[handover.toProviderId].status }
            : { id: handover.toProviderId },
        revocation: revocation ? {
            id: revocation.id, reason: revocation.reason, effectiveAt: revocation.effectiveAt,
            status: revocation.status, appliedAt: revocation.appliedAt, accreditationId: revocation.accreditationId,
        } : undefined,
        oldSlot: oldSlot ? { id: oldSlot.id, start: oldSlot.start, end: oldSlot.end, status: oldSlot.status } : undefined,
        newSlot: newSlot ? { id: newSlot.id, start: newSlot.start, end: newSlot.end, status: newSlot.status } : undefined,
        oldAppointment: oldHold ? { id: oldHold.id, state: oldHold.state, changedAt: oldHold.changedAt, releaseReason: oldHold.releaseReason } : undefined,
        newAppointment: newHold ? { id: newHold.id, state: newHold.state, changedAt: newHold.changedAt, releaseReason: newHold.releaseReason } : undefined,
        segments: handover.segments.map(segment => {
            const delivery = state.work[record.id];
            const stage = delivery?.stages.find(item => item.stage === segment.stage);
            const attempts = stage?.attempts.map(attempt => ({
                evidence: attempt.evidence, note: attempt.note, recordedAt: attempt.recordedAt,
                decision: attempt.decision, decidedAt: attempt.decidedAt, decisionNote: attempt.decisionNote,
                providerId: attempt.providerId, handoverId: attempt.handoverId,
            })) ?? [];
            return { ...segment, attempts };
        }),
        balance: handoverBalance(state, record, handover),
    };
}
