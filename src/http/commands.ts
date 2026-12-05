import { allow, conflict, missing, owner, type Actor, type Instant } from '../rules.js';
import * as catalog from '../providers/catalog.js';
import * as calendar from '../appointments/calendar.js';
import { resize } from '../appointments/planning.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from '../referrals/case.js';
import * as transfers from '../referrals/transfers.js';
import * as handover from '../referrals/handover.js';
import type { State } from '../storage/journal.js';
import * as input from './inputs.js';

type Body = Record<string, unknown>;
export interface Context {
    state: State;
    actor: Actor;
    body: Body;
    now: Instant;
    ids: string[];
}

export interface MutationRoute {
    pattern: RegExp;
    operation: string;
    run: (context: Context) => unknown;
}

function provider({ state, ids }: Context) {
    return catalog.byProvider(state.providers, ids[0]);
}

function referral({ state, ids }: Context) {
    return referrals.byCase(state.cases, ids[0]);
}

function ownDelivery(context: Context, role: 'provider' | 'enterprise') {
    const record = referral(context);
    const actorId = role === 'provider' ? referrals.signedOffer(record).providerId : record.enterpriseId;
    owner(context.actor, role, actorId);
    return record;
}

/** 交付类办理的机构权限：原机构或已确认交接的接手机构。 */
function deliveryAuthority(context: Context) {
    const record = referral(context);
    const authority = handover.providerAuthority(context.state, record, context.actor);
    return { record, ...authority };
}

function stageInput(context: Context) {
    const stage = input.choice(context.ids[1], '阶段', work.stageNames);
    if (referral(context).status !== 'in_service') {
        conflict('referral_not_in_service', '只有办理中的预约可登记或验收交付');
    }
    return {
        stage,
        evidence: input.identifier(context.body.evidence, '交付凭证'),
        note: input.text(context.body.note, '交付说明', 500),
    };
}

function createHandoverRoute(context: Context) {
    const { state, actor, body, now } = context;
    allow(actor, 'desk', 'provider');
    const record = referral(context);
    const parsed = input.handoverInput(body);
    if (actor.role === 'provider' && actor.id !== parsed.toProviderId) {
        conflict('handover_actor_mismatch', '只有拟接手机构可以提交本机构的交接报价');
    }
    const handoverRecord = handover.createHandover(state, record, {
        id: parsed.id,
        toProviderId: parsed.toProviderId,
        revocationId: parsed.revocationId,
        reason: parsed.reason,
        slotId: parsed.slotId,
        scope: parsed.scope,
        minutesHeld: parsed.minutesHeld,
    }, now, actor);
    const detail = handover.handoverDetail(state, handoverRecord);
    return { ...detail, handover: detail };
}

function handoverDecisionRoute(context: Context, decision: 'confirm' | 'decline' | 'cancel') {
    const { state, actor, body, now, ids } = context;
    const record = referral(context);
    const handoverRecord = handover.handoverById(state, ids[1]);
    if (handoverRecord.referralId !== record.id) {
        missing('handover_missing', '没有查到该交接单');
    }
    if (decision === 'cancel') {
        allow(actor, 'desk');
        const reason = input.text(body.reason, '撤销交接理由', 500);
        const detail = handover.handoverDetail(state, handover.cancelHandover(state, handoverRecord, now, reason, actor));
        return { ...detail, handover: detail };
    }
    if (actor.role === 'enterprise') {
        owner(actor, 'enterprise', record.enterpriseId);
    } else {
        allow(actor, 'desk');
    }
    if (decision === 'confirm') {
        const detail = handover.handoverDetail(state, handover.confirmHandover(state, handoverRecord, now, actor));
        return { ...detail, handover: detail };
    }
    const reason = input.text(body.reason, '拒绝接手理由', 500);
    const detail = handover.handoverDetail(state, handover.declineHandover(state, handoverRecord, now, reason, actor));
    return { ...detail, handover: detail };
}

function registerRevocationRoute(context: Context) {
    const { state, actor, body, now } = context;
    allow(actor, 'desk');
    const parsed = input.revocationInput(body);
    const current = provider(context);
    if (parsed.revision !== undefined && current.revision !== parsed.revision) {
        conflict('stale_directory_revision', '机构资料已更新，请重新确认当前版本');
    }
    const revocation = handover.registerRevocation(
        state, current.id,
        { id: parsed.id, effectiveAt: parsed.effectiveAt, reason: parsed.reason, accreditationId: parsed.accreditationId },
        now, actor,
    );
    const sweep = handover.processRevocations(state, now);
    // 同时提供扁平撤销字段与嵌套对象，便于办事端按任意一种回读结构处理。
    return { ...revocation, revocation, provider: current, sweep };
}

export const mutations: MutationRoute[] = [
    {
        pattern: /^\/providers$/,
        operation: 'register_provider',
        run: ({ state, actor, body, now }) => {
            allow(actor, 'desk');
            return catalog.register(state.providers, input.providerInput(body), now);
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/accreditation$/,
        operation: 'replace_accreditation',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'desk');
            const record = catalog.reseal(provider(context), input.certificateList(body.accreditations),
                input.int(body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER), now);
            return { provider: record, revoked: transfers.updateProviderOffers(state, record, now) };
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/suspend$/,
        operation: 'suspend_provider',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'desk');
            const record = catalog.suspend(provider(context), input.int(body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER),
                input.text(body.reason, '暂停理由', 500), now);
            return { provider: record, revoked: transfers.updateProviderOffers(state, record, now) };
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/resume$/,
        operation: 'resume_provider',
        run: context => {
            allow(context.actor, 'desk');
            const revision = input.int(context.body.revision, '当前版本', 1, Number.MAX_SAFE_INTEGER);
            return catalog.resume(provider(context), revision, context.now);
        },
    },
    {
        pattern: /^\/providers\/([^/]+)\/revocations$/,
        operation: 'register_revocation',
        run: context => registerRevocationRoute(context),
    },
    {
        pattern: /^\/providers\/([^/]+)\/revoke$/,
        operation: 'register_revocation',
        run: context => registerRevocationRoute(context),
    },
    {
        pattern: /^\/providers\/([^/]+)\/revocation$/,
        operation: 'register_revocation',
        run: context => registerRevocationRoute(context),
    },
    {
        pattern: /^\/slots$/,
        operation: 'publish_slot',
        run: ({ state, actor, body, now }) => {
            const request = input.slotInput(body);
            owner(actor, 'provider', request.providerId);
            const record = catalog.byProvider(state.providers, request.providerId);
            if (handover.revocationForProvider(state, request.providerId, now)) {
                conflict('revocation_effective', '该机构资质撤销已生效，不能再公布新的服务时段');
            }
            if (record.status !== 'active' || request.capabilities.some(cap => !record.accreditations.some(item =>
                item.capability === cap && item.startsAt <= request.start && request.end <= item.endsAt))) {
                conflict('provider_slot_scope', '开放时段内需要具有相应服务事项的有效资质');
            }
            return calendar.addSlot(state.calendar, request, now);
        },
    },
    {
        pattern: /^\/slots\/([^/]+)\/capacity$/,
        operation: 'resize_slot',
        run: ({ state, actor, body, now, ids }) => {
            const slot = calendar.slotById(state.calendar, ids[0]);
            owner(actor, 'provider', slot.providerId);
            return resize(state.calendar, slot.id, input.int(body.capacity, '可预约名额', 1, 32), now);
        },
    },
    {
        pattern: /^\/slots\/([^/]+)\/close$/,
        operation: 'close_slot',
        run: ({ state, actor, body, now, ids }) => {
            const slot = calendar.slotById(state.calendar, ids[0]);
            owner(actor, 'provider', slot.providerId);
            return transfers.shutSlot(state, slot.id, now, input.text(body.reason, '关闭理由', 500));
        },
    },
    {
        pattern: /^\/funds$/,
        operation: 'open_fund',
        run: ({ state, actor, body }) => {
            allow(actor, 'finance');
            return funding.createProgram(state.ledger, input.programInput(body));
        },
    },
    {
        pattern: /^\/funds\/([^/]+)\/archive$/,
        operation: 'archive_fund',
        run: ({ state, actor, ids, now }) => {
            allow(actor, 'finance');
            return funding.archiveProgram(state.ledger, ids[0], now);
        },
    },
    {
        pattern: /^\/referrals$/,
        operation: 'open_referral',
        run: ({ state, actor, body, now }) => {
            const request = input.requestInput(body);
            if (actor.role !== 'desk') {
                owner(actor, 'enterprise', request.enterpriseId);
            }
            return referrals.openCase(state.cases, request, now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers$/,
        operation: 'issue_offer',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'provider');
            const source = catalog.byProvider(state.providers, actor.id);
            return transfers.issue(state, referral(context), source, input.offerInput(body), now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers\/([^/]+)\/withdraw$/,
        operation: 'withdraw_offer',
        run: context => {
            const record = referral(context);
            const offer = referrals.offerById(record, context.ids[1]);
            owner(context.actor, 'provider', offer.providerId);
            return transfers.revoke(context.state, record, offer, context.now, input.text(context.body.reason, '撤回理由', 500));
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/offers\/([^/]+)\/accept$/,
        operation: 'accept_offer',
        run: context => {
            const record = referral(context);
            owner(context.actor, 'enterprise', record.enterpriseId);
            return transfers.accept(context.state, record, referrals.offerById(record, context.ids[1]), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handovers$/,
        operation: 'create_handover',
        run: context => createHandoverRoute(context),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handover$/,
        operation: 'create_handover',
        run: context => createHandoverRoute(context),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handovers\/([^/]+)\/confirm$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handover\/([^/]+)\/confirm$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handovers\/([^/]+)\/decline$/,
        operation: 'decline_handover',
        run: context => handoverDecisionRoute(context, 'decline'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handover\/([^/]+)\/decline$/,
        operation: 'decline_handover',
        run: context => handoverDecisionRoute(context, 'decline'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handovers\/([^/]+)\/cancel$/,
        operation: 'cancel_handover',
        run: context => handoverDecisionRoute(context, 'cancel'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handover\/([^/]+)\/cancel$/,
        operation: 'cancel_handover',
        run: context => handoverDecisionRoute(context, 'cancel'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/transfers$/,
        operation: 'create_handover',
        run: context => createHandoverRoute(context),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/transfers\/([^/]+)\/confirm$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/transfers\/([^/]+)\/accept$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/transfers\/([^/]+)\/decline$/,
        operation: 'decline_handover',
        run: context => handoverDecisionRoute(context, 'decline'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handovers\/([^/]+)\/accept$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/handover\/([^/]+)\/accept$/,
        operation: 'confirm_handover',
        run: context => handoverDecisionRoute(context, 'confirm'),
    },
    {
        pattern: /^\/referrals\/([^/]+)\/attend$/,
        operation: 'register_attendance',
        run: context => {
            deliveryAuthority(context);
            const record = referral(context);
            return transfers.attend(context.state, record, context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/terminate$/,
        operation: 'terminate_referral',
        run: context => {
            const record = referral(context);
            if (context.actor.role !== 'desk') {
                owner(context.actor, 'enterprise', record.enterpriseId);
            }
            return transfers.terminate(context.state, record, input.text(context.body.reason, '结束理由', 500), context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/stages\/([^/]+)\/report$/,
        operation: 'report_stage',
        run: context => {
            const record = referral(context);
            const { stage, evidence, note } = stageInput(context);
            const authority = handover.authorizeStageReport(context.state, record, context.actor, stage, context.now);
            return work.reportStage(work.workById(context.state.work, record.id), stage, evidence, note, context.now, {
                providerId: authority.providerId,
                ...(authority.handover ? { handoverId: authority.handover.id } : {}),
            });
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/stages\/([^/]+)\/review$/,
        operation: 'review_stage',
        run: context => {
            const record = ownDelivery(context, 'enterprise');
            const { stage, evidence, note } = stageInput(context);
            const decision = input.choice(context.body.decision, '验收结论', ['accepted', 'returned']);
            return work.decideStage(work.workById(context.state.work, record.id), stage, evidence, decision, note, context.now);
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/invoices$/,
        operation: 'file_invoice',
        run: context => {
            const record = referral(context);
            const authority = handover.providerAuthority(context.state, record, context.actor);
            const { body, state, now } = context;
            const handoverRecord = authority.handover ?? handover.activeHandoverForRecord(state, record);
            const originalProviderId = referrals.signedOffer(record).providerId;
            const stagePrices = handoverRecord && authority.providerId === handoverRecord.toProviderId
                ? Object.fromEntries(handoverRecord.scope.map(line => [line.stage, line.amount])) as Partial<Record<work.StageName, number>>
                : undefined;
            const allowPartial = Boolean(handoverRecord);
            return work.fileInvoice(work.workById(state.work, record.id), input.identifier(body.id, '请款编号'),
                input.money(body.amount, '申请金额'),
                input.list(body.evidence, '已验收事项凭证', 1, 3, item => input.identifier(item, '凭证编号')), now, {
                    providerId: authority.providerId,
                    fallbackProviderId: originalProviderId,
                    handoverId: handoverRecord && authority.providerId !== originalProviderId ? handoverRecord.id : undefined,
                    stagePrices,
                    ...(allowPartial ? { allowPartial: true } : {}),
                });
        },
    },
    {
        pattern: /^\/referrals\/([^/]+)\/invoices\/([^/]+)\/review$/,
        operation: 'review_invoice',
        run: context => {
            const { state, actor, now, ids, body } = context;
            allow(actor, 'finance');
            return transfers.finishInvoice(state, referral(context), ids[1],
                input.choice(body.decision, '审核结论', ['approved', 'declined']),
                input.text(body.note, '审核说明', 500),
                input.optional(body.receipt, item => input.identifier(item, '付款回单')), now);
        },
    },
    {
        pattern: /^\/operations\/expire$/,
        operation: 'expire_offers',
        run: ({ state, actor, now }) => {
            allow(actor, 'desk');
            return transfers.expire(state, now);
        },
    },
    {
        pattern: /^\/operations\/revocations\/process$/,
        operation: 'process_revocations',
        run: ({ state, actor, now }) => {
            allow(actor, 'desk');
            return handover.processRevocations(state, now);
        },
    },
    {
        pattern: /^\/operations\/revocation\/process$/,
        operation: 'process_revocations',
        run: ({ state, actor, now }) => {
            allow(actor, 'desk');
            return handover.processRevocations(state, now);
        },
    },
];
