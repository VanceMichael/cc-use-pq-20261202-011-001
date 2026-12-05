import { addMinutes, cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export const stageNames = ['intake', 'assessment', 'handoff'] as const;
export type StageName = typeof stageNames[number];

export interface ScopeLine {
    stage: StageName;
    amount: number;
    withinHours: number;
}

export interface Attempt {
    evidence: string;
    note: string;
    recordedAt: Instant;
    decision?: 'accepted' | 'returned';
    decidedAt?: Instant;
    decisionNote?: string;
    /** 实际报送该凭证的机构；交接后退回材料的补交由接手机构登记 */
    providerId?: string;
    /** 该凭证报送时所处的交接单 */
    handoverId?: string;
}

export interface Stage extends ScopeLine {
    dueAt: Instant;
    attempts: Attempt[];
}

export interface Invoice {
    id: string;
    amount: number;
    evidence: string[];
    filedAt: Instant;
    status: 'filed' | 'approved' | 'declined';
    decidedAt?: Instant;
    decisionNote?: string;
    receipt?: string;
    /** 请款归属机构：原机构或接手机构；老记录缺省视为原预约机构 */
    providerId?: string;
    /** 该请款对应的交接单 */
    handoverId?: string;
}

export interface Work {
    referralId: string;
    start: Instant;
    stages: Stage[];
    invoices: Invoice[];
    status: 'open' | 'closed' | 'settled';
    closedAt?: Instant;
    closedReason?: string;
}

export function validateScope(lines: ScopeLine[]) {
    if (lines.length !== stageNames.length || lines.some((line, index) => stageNames[index] !== line.stage)) {
        cap('scope_stage_order', '报价应依次包含启动、评估和交接三个阶段');
    }
    for (const [index, line] of lines.entries()) {
        if (index > 0 && lines[index - 1].withinHours >= line.withinHours) {
            cap('scope_due_order', '后续阶段的交付期限须晚于前一阶段');
        }
    }
    return lines.reduce((sum, line) => sum + line.amount, 0);
}

export function openWork(referralId: string, start: Instant, lines: ScopeLine[]): Work {
    return {
        referralId,
        start,
        stages: lines.map(line => ({
            ...line,
            dueAt: addMinutes(start, line.withinHours * 60),
            attempts: [],
        })),
        invoices: [],
        status: 'open',
    };
}

export function workById(allWork: Record<string, Work>, id: string): Work {
    return allWork[id] ?? missing('work_missing', '找不到履约单，企业应先确认预约');
}

export function latestAttempt(stage: Stage): Attempt | undefined {
    return stage.attempts.at(-1);
}

function byStage(work: Work, name: StageName): Stage {
    return work.stages.find(stage => stage.stage === name) ?? missing('stage_missing', '没有该交付阶段');
}

export interface ReportAttribution {
    providerId: string;
    handoverId?: string;
}

export function reportStage(
    work: Work,
    name: StageName,
    evidence: string,
    note: string,
    now: Instant,
    attribution?: ReportAttribution,
): Stage {
    if (work.status !== 'open' || now < work.start) {
        conflict('work_not_reportable', '履约单已结束或尚未开始服务');
    }
    const stage = byStage(work, name);
    const previous = work.stages.slice(0, work.stages.indexOf(stage));
    if (!previous.every(item => latestAttempt(item)?.decision === 'accepted')) {
        conflict('prior_stage_pending', '须先完成前面阶段并由企业验收');
    }
    const latest = latestAttempt(stage);
    if (latest && latest.decision !== 'returned') {
        conflict('stage_current_evidence', '已有待验收或已接受的交付凭证');
    }
    if (work.stages.some(item => item.attempts.some(attempt => attempt.evidence === evidence))) {
        conflict('evidence_used', '该凭证已在本服务单中登记');
    }
    stage.attempts.push({
        evidence,
        note,
        recordedAt: now,
        ...(attribution ? { providerId: attribution.providerId, ...(attribution.handoverId ? { handoverId: attribution.handoverId } : {}) } : {}),
    });
    return stage;
}

export function decideStage(
    work: Work,
    name: StageName,
    evidence: string,
    decision: NonNullable<Attempt['decision']>,
    note: string,
    now: Instant,
): Stage {
    if (work.status !== 'open') {
        conflict('work_closed', '已结束的履约阶段不能重做验收');
    }
    const stage = byStage(work, name);
    const attempt = latestAttempt(stage);
    if (!attempt || attempt.evidence !== evidence || attempt.decision) {
        conflict('stage_attempt_changed', '当前待验收凭证已变更，请回读后确认');
    }
    attempt.decision = decision;
    attempt.decidedAt = now;
    attempt.decisionNote = note;
    return stage;
}

function acceptedStages(work: Work): { stage: Stage; attempt: Attempt }[] {
    return work.stages.flatMap(stage => {
        const attempt = latestAttempt(stage);
        return attempt?.decision === 'accepted' ? [{ stage, attempt }] : [];
    });
}

export function closeWork(work: Work, now: Instant, reason: string): Work {
    if (work.status !== 'open') {
        conflict('work_closed', '该履约单已结束');
    }
    if (work.stages.some(stage => {
        const attempt = latestAttempt(stage);
        return attempt && !attempt.decision;
    })) {
        conflict('decision_pending', '仍有未审查的交付凭证，应由企业给出结论');
    }
    work.closedAt = now;
    work.closedReason = reason;
    work.status = 'closed';
    return work;
}

export function invoiceable(work: Work) {
    const accepted = acceptedStages(work);
    return {
        maximum: accepted.reduce((sum, item) => sum + item.stage.amount, 0),
        evidence: accepted.map(item => item.attempt.evidence),
        delivered: accepted.length === work.stages.length,
    };
}

export interface ProviderBillable {
    stage: StageName;
    evidence: string;
    price: number;
    providerId: string;
    handoverId?: string;
}

/**
 * 按凭证实际报送归属归集某机构可请款的已验收事项。
 * 交接后同一阶段可能先有原机构被退回的材料、再有接手机构补交并被接受的材料，
 * 只有最新一次被接受的凭证归属机构可以就该事项请款，避免同一事项重复请款。
 */
export function billableForProvider(
    work: Work,
    providerId: string,
    fallbackProviderId?: string,
    stagePrices?: Partial<Record<StageName, number>>,
): ProviderBillable[] {
    return acceptedStages(work).flatMap(({ stage, attempt }) => {
        const owner = attempt.providerId ?? fallbackProviderId;
        if (owner !== providerId) {
            return [];
        }
        return [{
            stage: stage.stage,
            evidence: attempt.evidence,
            price: stagePrices?.[stage.stage] ?? stage.amount,
            providerId,
            ...(attempt.handoverId ? { handoverId: attempt.handoverId } : {}),
        }];
    });
}

export interface FileInvoiceOptions {
    providerId?: string;
    fallbackProviderId?: string;
    handoverId?: string;
    /** 交接报价中各阶段约定的价格，缺省沿用原报价阶段金额 */
    stagePrices?: Partial<Record<StageName, number>>;
    /** 分段交接模式下允许履约未全部完成时，由某一机构就其已验收部分请款 */
    allowPartial?: boolean;
}

export function fileInvoice(work: Work, id: string, amount: number, evidence: string[], now: Instant, options: FileInvoiceOptions = {}): Invoice {
    const legacy = options.providerId === undefined;
    const mine = legacy ? acceptedStages(work).map(({ stage, attempt }) => ({
        stage: stage.stage, evidence: attempt.evidence, price: stage.amount, providerId: options.fallbackProviderId ?? '',
    })) : billableForProvider(work, options.providerId!, options.fallbackProviderId, options.stagePrices);
    const limits = {
        maximum: mine.reduce((sum, item) => sum + item.price, 0),
        evidence: mine.map(item => item.evidence),
        delivered: acceptedStages(work).length === work.stages.length,
    };
    if (work.status === 'settled'
        || (work.status === 'open' && !options.allowPartial && !limits.delivered)) {
        conflict('work_not_invoiceable', '只有整单验收或提前结束的履约可以请款');
    }
    if (work.invoices.some(invoice => invoice.id === id)) {
        conflict('active_invoice_exists', '请款编号已使用或本单已经有待审核款项');
    }
    if (work.invoices.some(invoice => invoice.status !== 'declined'
        && (legacy || invoice.providerId === options.providerId))) {
        conflict('active_invoice_exists', '该机构已有待审核或已通过的请款，更正金额请使用新请款编号');
    }
    if (amount <= 0 || amount > limits.maximum) {
        cap('invoice_amount', '请款金额须为正数且不超过本机构已验收事项的报价');
    }
    if (new Set(evidence).size !== evidence.length
        || [...evidence].sort().join('/') !== [...limits.evidence].sort().join('/')) {
        cap('invoice_evidence', '申请凭证须与本机构全部已验收事项一致');
    }
    const alreadyBilled = new Set(work.invoices
        .filter(invoice => invoice.status === 'approved')
        .flatMap(invoice => invoice.evidence));
    if (evidence.some(item => alreadyBilled.has(item))) {
        conflict('evidence_already_billed', '该验收事项已经核销请款，不能重复请款');
    }
    const invoice: Invoice = {
        id, amount, evidence, filedAt: now, status: 'filed',
        ...(options.providerId ? { providerId: options.providerId } : {}),
        ...(options.handoverId ? { handoverId: options.handoverId } : {}),
    };
    work.invoices.push(invoice);
    return invoice;
}

export function invoiceKey(work: Work, id: string): string {
    return keyFor(work.referralId, id);
}

export function settleWork(work: Work, now: Instant): Work {
    if (work.status === 'settled') {
        return work;
    }
    work.status = 'settled';
    work.closedAt ??= now;
    return work;
}

export function decideInvoice(
    work: Work,
    id: string,
    decision: 'approved' | 'declined',
    note: string,
    receipt: string | undefined,
    now: Instant,
): Invoice {
    const invoice = work.invoices.find(item => item.id === id);
    if (work.status === 'settled' || !invoice || invoice.status !== 'filed') {
        conflict('invoice_not_pending', '没有该笔待审核的请款');
    }
    if (decision === 'approved' && !receipt) {
        cap('invoice_receipt', '通过审核时需要付款回单编号');
    }
    invoice.status = decision;
    invoice.decidedAt = now;
    invoice.decisionNote = note;
    if (decision === 'approved') {
        invoice.receipt = receipt;
        work.closedAt ??= now;
    }
    return invoice;
}

export function workStatus(work: Work, now: Instant) {
    return {
        ...work,
        invoiceable: invoiceable(work),
        stages: work.stages.map(stage => ({
            ...stage,
            overdue: work.status === 'open' && stage.dueAt < now && latestAttempt(stage)?.decision !== 'accepted',
        })),
    };
}
