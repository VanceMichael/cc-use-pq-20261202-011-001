import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    base, book, desk, e1, e2, finance, harness, offer, p1, p2, provider, referral, seed,
} from './support.js';

const R_CROSS = '2026-12-08T10:30:00.000Z';
const day = (hour: string) => `2026-12-08T${hour}:00.000Z`;

const remainingScope = [
    { stage: 'assessment', amount: 2000, withinHours: 24 },
    { stage: 'handoff', amount: 3000, withinHours: 48 },
] as const;

async function setupCrossing(t: Parameters<typeof harness>[0]) {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider(p2.id));
    await book(h);
    h.setTime(day('10:00'));
    await h.ok('/referrals/r1/attend', p1, {});
    await h.ok('/referrals/r1/stages/intake/report', p1, { evidence: 'intake-a', note: '启动会议' });
    await h.ok('/referrals/r1/stages/intake/review', e1, { evidence: 'intake-a', note: '启动确认', decision: 'accepted' });
    await h.ok('/referrals/r1/stages/assessment/report', p1, { evidence: 'assess-old', note: '初版评估' });
    await h.ok('/referrals/r1/stages/assessment/review', e1, {
        evidence: 'assess-old', note: '工序材料不全', decision: 'returned',
    });
    h.setTime(day('10:25'));
    const revocation = await h.ok('/providers/p1/revocations', desk, {
        id: 'rev1', effectiveAt: R_CROSS, reason: '主管部门撤销 p1 资质',
    });
    assert.equal(revocation.result.revocation.status, 'scheduled');
    h.setTime(R_CROSS);
    const sweep = await h.ok('/operations/revocations/process', desk, {});
    assert.deepEqual(sweep.result.applied, ['rev1']);
    assert.deepEqual(sweep.result.affectedReferrals, ['r1']);
    return h;
}

test('跨过生效时点的到场预约分段交接：退回材料可追溯，两段归属分别核销且对账平衡', async t => {
    const h = await setupCrossing(t);

    const pending = await h.get('/operations/pending', desk);
    assert.deepEqual(pending.handoverRequired.map((item: { referral: string }) => item.referral), ['r1']);

    // 生效后原机构不能继续报送新交付（此处先撞到撤销时效，而非交接移交）。
    h.setTime(day('10:31'));
    await h.denied('/referrals/r1/stages/assessment/report', p1,
        { evidence: 'assess-again', note: '原机构补交' }, 409, 'revocation_effective');

    // 办事员发起交接，接手方 p2 承接未验收的评估与交接阶段，报价不得挤占已赚的 1000。
    const created = await h.ok('/referrals/r1/handovers', desk, {
        id: 'h1', toProviderId: p2.id, revocationId: 'rev1', reason: '资质撤销分段交接',
        scope: remainingScope,
    });
    const h1 = created.result;
    assert.equal(h1.status, 'proposed');
    assert.equal(h1.kind, 'continue');
    assert.equal(h1.boundary, 'crossing');
    assert.equal(h1.quote, 5000);
    assert.equal(h1.fromProvider.id, p1.id);
    assert.equal(h1.toProvider.id, p2.id);
    assert.deepEqual(h1.segments.map((s: { stage: string; state: string; ownerProviderId: string }) =>
        [s.stage, s.state, s.ownerProviderId]), [
        ['intake', 'accepted_old', 'p1'],
        ['assessment', 'returned', 'p2'],
        ['handoff', 'none', 'p2'],
    ]);
    assert.equal(h1.balance.acceptedByOriginal, 1000);
    assert.equal(h1.balance.successorCeiling, 5000);

    // 交接确认前接手机构没有任何交付权限。
    await h.denied('/referrals/r1/stages/assessment/report', p2,
        { evidence: 'assess-new', note: '接手方补交' }, 403, 'role_forbidden');

    h.setTime(day('10:33'));
    const confirmed = await h.ok('/referrals/r1/handovers/h1/confirm', e1, {});
    assert.equal(confirmed.result.status, 'confirmed');
    assert.equal(confirmed.result.confirmedBy, e1.id);

    // 接手方补交上一阶段被退回的材料：新凭证登记在 p2 与 h1 名下，旧退回记录保留。
    h.setTime(day('10:40'));
    await h.ok('/referrals/r1/stages/assessment/report', p2,
        { evidence: 'assess-new', note: '补齐工序附件' });
    await h.ok('/referrals/r1/stages/assessment/review', e1,
        { evidence: 'assess-new', note: '评估通过', decision: 'accepted' });
    await h.ok('/referrals/r1/stages/handoff/report', p2,
        { evidence: 'handoff-a', note: '交接清单与对账依据' });
    await h.ok('/referrals/r1/stages/handoff/review', e1,
        { evidence: 'handoff-a', note: '交接完成', decision: 'accepted' });

    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'in_service');
    const assessment = view.delivery.stages.find((s: { stage: string }) => s.stage === 'assessment');
    assert.deepEqual(assessment.attempts.map((a: { evidence: string; decision?: string; providerId: string; handoverId?: string }) =>
        [a.evidence, a.decision, a.providerId, a.handoverId]), [
        ['assess-old', 'returned', 'p1', undefined],
        ['assess-new', 'accepted', 'p2', 'h1'],
    ]);
    assert.equal(view.balance.acceptedByOriginal, 1000);
    assert.equal(view.balance.acceptedBySuccessor, 5000);
    assert.equal(view.balance.handoverQuote, 5000);
    assert.equal(view.handovers.length, 1);

    // 原机构就自己已验收的启动阶段请款 1000，财务核销后原额度仍保留接手履约部分。
    await h.ok('/referrals/r1/invoices', p1, { id: 'inv-p1', amount: 1000, evidence: ['intake-a'] });
    await h.ok('/referrals/r1/invoices/inv-p1/review', finance, {
        decision: 'approved', note: '原机构已完成启动阶段', receipt: 'rec-p1',
    });
    const afterOld = await h.get('/funds/fund', finance);
    assert.equal(afterOld.paid, 1000);
    assert.equal(afterOld.reserved, 5000);
    const receiptOld = await h.get('/payments/rec-p1', finance);
    assert.equal(receiptOld.executingProvider, p1.id);
    assert.equal(receiptOld.originalProvider, p1.id);
    assert.equal(receiptOld.paid, 1000);
    assert.equal(receiptOld.segmented, false);
    assert.deepEqual(receiptOld.milestones.map((m: { evidence: string; providerId: string }) =>
        [m.evidence, m.providerId]), [['intake-a', 'p1']]);
    const midView = await h.get('/referrals/r1', finance);
    assert.equal(midView.status, 'in_service');

    // 接手方就剩余两个已验收阶段请款；凭证必须恰好属于自己，不能夹带原机构事项。
    await h.denied('/referrals/r1/invoices', p2, {
        id: 'inv-p2-bad', amount: 5000, evidence: ['intake-a', 'assess-new', 'handoff-a'],
    }, 422, 'invoice_evidence');
    await h.ok('/referrals/r1/invoices', p2, {
        id: 'inv-p2', amount: 5000, evidence: ['assess-new', 'handoff-a'],
    });
    // 同一机构已有待审核请款时不能再提一笔。
    await h.denied('/referrals/r1/invoices', p2, {
        id: 'inv-p2-2', amount: 2000, evidence: ['assess-new'],
    }, 409, 'active_invoice_exists');
    await h.ok('/referrals/r1/invoices/inv-p2/review', finance, {
        decision: 'approved', note: '接手机构完成评估与交接', receipt: 'rec-p2',
    });

    const receiptNew = await h.get('/payments/rec-p2', finance);
    assert.equal(receiptNew.executingProvider, p2.id);
    assert.equal(receiptNew.originalProvider, p1.id);
    assert.equal(receiptNew.handoverId, 'h1');
    assert.equal(receiptNew.segmented, true);
    assert.equal(receiptNew.paid, 5000);
    assert.equal(receiptNew.accreditation.accreditationId, 'p2-acc');
    assert.deepEqual(receiptNew.milestones.map((m: { stage: string; providerId: string }) =>
        [m.stage, m.providerId]), [['assessment', 'p2'], ['handoff', 'p2']]);

    const finalView = await h.get('/referrals/r1', e1);
    assert.equal(finalView.status, 'settled');
    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true, JSON.stringify(reconcile.problems));
    assert.deepEqual(reconcile.entries.map((entry: { kind: string; amount: number; providerId?: string }) =>
        [entry.kind, entry.amount, entry.providerId ?? null]), [
        ['reserve', 6000, null],
        ['spend', 1000, 'p1'],
        ['spend', 5000, 'p2'],
    ]);

    const operations = await h.get('/operations/handovers', finance);
    assert.equal(operations.length, 1);
    assert.equal(operations[0].id, 'h1');
    assert.equal(operations[0].status, 'confirmed');
    const revocations = await h.get('/providers/p1/revocations', desk);
    assert.equal(revocations[0].id, 'rev1');
    assert.equal(revocations[0].status, 'effective');
    // 接手机构也能回查交接与履约痕迹。
    const asP2 = await h.get('/referrals/r1', p2);
    assert.equal(asP2.handover.id, 'h1');
    assert.equal(asP2.delivery.stages.length, 3);
});

test('未到场预约改接合格机构新时段：确认后旧时段释放，新机构全额履约且不突破原费用上限', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider(p2.id));
    const newSlot = {
        id: 'slot-p2-new', providerId: p2.id, capacity: 1, capabilities: ['diagnostics'],
        start: '2026-12-09T10:00:00.000Z', end: '2026-12-09T11:00:00.000Z',
    };
    await h.ok('/slots', p2, newSlot);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, { id: 'o1', slotId: 'slot1', minutesHeld: 120, scope: [
        { stage: 'intake', amount: 1000, withinHours: 2 },
        { stage: 'assessment', amount: 2000, withinHours: 24 },
        { stage: 'handoff', amount: 3000, withinHours: 48 },
    ] });
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});

    h.setTime(R_CROSS);
    await h.ok('/providers/p1/revoke', desk, { id: 'rev-b', effectiveAt: R_CROSS, reason: '撤销' });
    await h.ok('/operations/revocations/process', desk, {});

    h.setTime(day('10:32'));
    const created = await h.ok('/referrals/r1/handovers', desk, {
        id: 'h2', toProviderId: p2.id, revocationId: 'rev-b',
        slotId: 'slot-p2-new', minutesHeld: 120,
        scope: [
            { stage: 'intake', amount: 1000, withinHours: 2 },
            { stage: 'assessment', amount: 2000, withinHours: 24 },
            { stage: 'handoff', amount: 3000, withinHours: 48 },
        ],
    });
    assert.equal(created.result.kind, 'reschedule');
    assert.equal(created.result.quote, 6000);
    assert.equal(created.result.newAppointment.state, 'held');
    // 确认前旧预约仍是原机构名下的正式承诺。
    const before = await h.get('/referrals/r1', e1);
    assert.equal(before.appointment.state, 'confirmed');
    assert.equal(before.appointment.id, 'r1/o1');

    h.setTime(day('10:35'));
    await h.ok('/referrals/r1/handovers/h2/confirm', e1, {});
    const afterConfirm = await h.get('/referrals/r1', e1);
    assert.equal(afterConfirm.appointment.state, 'released');
    assert.equal(afterConfirm.handover.newAppointment.state, 'confirmed');
    assert.equal(afterConfirm.handover.slotId, 'slot-p2-new');

    h.setTime('2026-12-09T10:00:00.000Z');
    await h.ok('/referrals/r1/attend', p2, {});
    for (const [stage, evidence] of [['intake', 'n-intake'], ['assessment', 'n-assess'], ['handoff', 'n-handoff']] as const) {
        await h.ok(`/referrals/r1/stages/${stage}/report`, p2, { evidence, note: '新机构交付' });
        await h.ok(`/referrals/r1/stages/${stage}/review`, e1, { evidence, note: '验收通过', decision: 'accepted' });
    }
    await h.ok('/referrals/r1/invoices', p2, { id: 'inv-b', amount: 6000, evidence: ['n-intake', 'n-assess', 'n-handoff'] });
    await h.ok('/referrals/r1/invoices/inv-b/review', finance, {
        decision: 'approved', note: '新机构全额履约', receipt: 'rec-b',
    });
    const payment = await h.get('/payments/rec-b', finance);
    assert.equal(payment.executingProvider, p2.id);
    assert.equal(payment.serviceDate.start, '2026-12-09T10:00:00.000Z');
    assert.equal(payment.accreditation.accreditationId, 'p2-acc');
    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true, JSON.stringify(reconcile.problems));
    assert.equal(reconcile.paid, 6000);
    // 原企业费用上限仍为 7000，交接报价 6000 未突破原承诺额度。
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.maximumQuote, 7000);
    assert.equal(view.balance.originalQuote, 6000);
    assert.equal(view.status, 'settled');
});

test('企业拒绝接手后，已接受部分仍按原机构归属结算并释放其余额度', async t => {
    const h = await setupCrossing(t);
    h.setTime(day('10:32'));
    const created = await h.ok('/referrals/r1/handovers', desk, {
        id: 'h3', toProviderId: p2.id, revocationId: 'rev1', scope: remainingScope,
    });
    assert.equal(created.result.status, 'proposed');
    const declined = await h.ok('/referrals/r1/handovers/h3/decline', e1, { reason: '企业只需原机构已完成的启动阶段' });
    assert.equal(declined.result.status, 'declined');
    assert.match(declined.result.declineReason ?? '', /原机构/);

    h.setTime(day('10:40'));
    await h.ok('/referrals/r1/terminate', e1, { reason: '企业拒绝接手，结束剩余服务' });
    const ended = await h.get('/referrals/r1', e1);
    assert.equal(ended.status, 'ended');
    assert.equal(ended.appointment.state, 'fulfilled');
    assert.equal(ended.funding.committed, 6000);

    await h.ok('/referrals/r1/invoices', p1, { id: 'inv-c', amount: 1000, evidence: ['intake-a'] });
    await h.ok('/referrals/r1/invoices/inv-c/review', finance, {
        decision: 'approved', note: '按原归属结算已验收启动阶段', receipt: 'rec-c',
    });
    const payment = await h.get('/payments/rec-c', finance);
    assert.equal(payment.executingProvider, p1.id);
    assert.equal(payment.paid, 1000);
    assert.equal(payment.remainingReleased, 5000);
    const reconcile = await h.get('/funds/fund/reconcile', finance);
    assert.equal(reconcile.balanced, true, JSON.stringify(reconcile.problems));
    assert.deepEqual(reconcile.entries.map((entry: { kind: string; amount: number }) => [entry.kind, entry.amount]), [
        ['reserve', 6000], ['spend', 1000], ['release', 5000],
    ]);
});

test('撤销处理与接手确认在同一时刻并发到达时两笔办理都落账且状态一致', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider(p2.id));
    await book(h);
    h.setTime(day('10:00'));
    await h.ok('/referrals/r1/attend', p1, {});
    await h.ok('/referrals/r1/stages/intake/report', p1, { evidence: 'i', note: '启动' });
    await h.ok('/referrals/r1/stages/intake/review', e1, { evidence: 'i', decision: 'accepted', note: '通过' });
    h.setTime(day('10:25'));
    await h.ok('/providers/p1/revocations', desk, { id: 'rev-race', effectiveAt: R_CROSS, reason: '撤销' });
    await h.ok('/referrals/r1/handovers', desk, {
        id: 'h-race', toProviderId: p2.id, revocationId: 'rev-race', scope: remainingScope,
    });
    h.setTime(R_CROSS);
    const [sweepReply, confirmReply] = await Promise.all([
        h.post('/operations/revocations/process', desk, {}, 'race-sweep'),
        h.post('/referrals/r1/handovers/h-race/confirm', e1, {}, 'race-confirm'),
    ]);
    assert.equal(sweepReply.status, 200, JSON.stringify(sweepReply.data));
    assert.equal(confirmReply.status, 200, JSON.stringify(confirmReply.data));
    const rev = await h.get('/providers/p1/revocations', desk);
    assert.equal(rev[0].status, 'effective');
    const ho = await h.get('/referrals/r1/handovers/h-race', desk);
    assert.equal(ho.status, 'confirmed');
    assert.equal(ho.confirmedAt, R_CROSS);
    const pending = await h.get('/operations/pending', desk);
    assert.deepEqual(pending.handoverRequired, []);
});

test('完全落在撤销生效前的时段照常办理，边界外的新交接受到报价与权限约束', async t => {
    const h = await harness(t);
    await h.ok('/providers', desk, provider());
    await h.ok('/slots', p1, {
        id: 'slot-early', providerId: p1.id, capacity: 1, capabilities: ['diagnostics'],
        start: '2026-12-08T08:00:00.000Z', end: '2026-12-08T09:00:00.000Z',
    });
    await h.ok('/funds', finance, { id: 'fund', district: 'north', year: 2026, budget: 50000, enterpriseLimit: 20000 });
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, { id: 'o1', slotId: 'slot-early', minutesHeld: 120, scope: [
        { stage: 'intake', amount: 1000, withinHours: 2 },
        { stage: 'assessment', amount: 2000, withinHours: 24 },
        { stage: 'handoff', amount: 3000, withinHours: 48 },
    ] });
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    h.setTime('2026-12-08T08:00:00.000Z');
    await h.ok('/referrals/r1/attend', p1, {});
    for (const stage of ['intake', 'assessment', 'handoff']) {
        await h.ok(`/referrals/r1/stages/${stage}/report`, p1, { evidence: stage, note: '按时交付' });
        await h.ok(`/referrals/r1/stages/${stage}/review`, e1, { evidence: stage, decision: 'accepted', note: '验收' });
    }
    h.setTime('2026-12-08T09:20:00.000Z');
    await h.ok('/providers/p1/revoke', desk, { id: 'rev-before', effectiveAt: '2026-12-08T09:30:00.000Z', reason: '撤销' });
    h.setTime('2026-12-08T09:30:00.000Z');
    const sweep = await h.ok('/operations/expire', desk, {});
    assert.deepEqual(sweep.result.handoverRequired, []);
    const pending = await h.get('/operations/pending', desk);
    assert.deepEqual(pending.handoverRequired, []);
    await h.ok('/referrals/r1/invoices', p1, { id: 'inv-e', amount: 6000, evidence: ['intake', 'assessment', 'handoff'] });
    await h.ok('/referrals/r1/invoices/inv-e/review', finance, {
        decision: 'approved', note: '撤销前完成的预约照常结算', receipt: 'rec-e',
    });
    const payment = await h.get('/payments/rec-e', finance);
    assert.equal(payment.executingProvider, p1.id);
    assert.equal(payment.paid, 6000);
    assert.equal((await h.get('/referrals/r1')).status, 'settled');
});

test('交接发起的业务校验：未到场须给新时段、同机构拒绝、阶段价格与已验收阶段不可移交、跨企业确认禁止', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/providers', desk, provider(p2.id));
    await h.ok('/slots', p2, {
        id: 'slot-p2-later', providerId: p2.id, capacity: 1, capabilities: ['diagnostics'],
        start: '2026-12-09T10:00:00.000Z', end: '2026-12-09T11:00:00.000Z',
    });
    await book(h);
    await h.ok('/providers/p1/revocations', desk, { id: 'rev-g', effectiveAt: R_CROSS, reason: '撤销' });

    // 已确认但未到场：continue 推断不成立且没有新时段。
    await h.denied('/referrals/r1/handovers', desk, {
        id: 'hg0', toProviderId: p2.id, revocationId: 'rev-g', scope: remainingScope,
    }, 422, 'handover_slot_required');
    // 接手机构不能就是原机构。
    await h.denied('/referrals/r1/handovers', desk, {
        id: 'hg1', toProviderId: p1.id, revocationId: 'rev-g', slotId: 'slot-p2-later',
        scope: [{ stage: 'intake', amount: 1000, withinHours: 2 }],
    }, 422, 'handover_same_provider');
    // 阶段报价不得高于原约定该阶段金额。
    await h.denied('/referrals/r1/handovers', desk, {
        id: 'hg2', toProviderId: p2.id, revocationId: 'rev-g', slotId: 'slot-p2-later',
        scope: [{ stage: 'intake', amount: 1500, withinHours: 2 }],
    }, 422, 'handover_stage_amount');
    // 合格交接可以创建，新时段占位被保留。
    const created = await h.ok('/referrals/r1/handovers', desk, {
        id: 'hg3', toProviderId: p2.id, revocationId: 'rev-g', slotId: 'slot-p2-later',
        scope: [{ stage: 'intake', amount: 1000, withinHours: 2 }],
    });
    assert.equal(created.result.quote, 1000);
    assert.equal(created.result.newAppointment.state, 'held');
    // 同一单不能再有进行中的交接。
    await h.denied('/referrals/r1/handovers', desk, {
        id: 'hg4', toProviderId: p2.id, revocationId: 'rev-g', slotId: 'slot-p2-later',
        scope: [{ stage: 'intake', amount: 1000, withinHours: 2 }],
    }, 409, 'handover_exists');
    // 别的企业不能确认该交接。
    await h.denied('/referrals/r1/handovers/hg3/confirm', e2, {}, 403, 'role_forbidden');
    // 非参与企业不能回查交接单。
    const asOtherEnterprise = await fetch(h.origin + '/referrals/r1/handovers/hg3', {
        headers: { 'x-desk-role': 'enterprise', 'x-desk-actor': e2.id },
    });
    assert.equal(asOtherEnterprise.status, 403);
    // 接手机构自身可以回查。
    const detail = await h.get('/referrals/r1/handovers/hg3', p2);
    assert.equal(detail.id, 'hg3');
    assert.equal(detail.toProvider.id, p2.id);
});

test('撤销生效后的后段预约须先交接才能出席；别名路由与重启持久化一致', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'handover-persist-'));
    const h = await harness(t, { directory, now: base });
    await h.ok('/providers', desk, provider());
    await h.ok('/slots', p1, {
        id: 'slot-after', providerId: p1.id, capacity: 1, capabilities: ['diagnostics'],
        start: '2026-12-08T14:00:00.000Z', end: '2026-12-08T15:00:00.000Z',
    });
    await h.ok('/funds', finance, { id: 'fund', district: 'north', year: 2026, budget: 50000, enterpriseLimit: 20000 });
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot-after'));
    await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    await h.ok('/providers/p1/revocation', desk, { id: 'rev-after', effectiveAt: '2026-12-08T09:00:00.000Z', reason: '撤销' });

    h.setTime('2026-12-08T14:00:00.000Z');
    await h.ok('/operations/revocations/process', desk, {});
    await h.denied('/referrals/r1/attend', p1, {}, 409, 'handover_required');
    const revs = await h.get('/providers/p1/revocation', desk);
    assert.equal(revs[0].id, 'rev-after');
    assert.equal(revs[0].status, 'effective');

    await h.ok('/providers', desk, provider(p2.id));
    await h.ok('/slots', p2, {
        id: 'slot-p2-after', providerId: p2.id, capacity: 1, capabilities: ['diagnostics'],
        start: '2026-12-09T14:00:00.000Z', end: '2026-12-09T15:00:00.000Z',
    });
    assert.deepEqual(await h.get('/referrals/r1/transfers', desk), []);
    const created = await h.ok('/referrals/r1/transfers', desk, {
        id: 'ht1', toProviderId: p2.id, revocationId: 'rev-after', slotId: 'slot-p2-after',
        scope: [
            { stage: 'intake', amount: 1000, withinHours: 2 },
            { stage: 'assessment', amount: 2000, withinHours: 24 },
            { stage: 'handoff', amount: 3000, withinHours: 48 },
        ],
    });
    assert.equal(created.result.status, 'proposed');
    const confirmed = await h.ok('/referrals/r1/transfers/ht1/accept', e1, {});
    assert.equal(confirmed.result.status, 'confirmed');

    await h.close();
    const restored = await harness(t, { directory, now: '2026-12-08T14:05:00.000Z' });
    const list = await restored.get('/referrals/r1/transfers', desk);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'ht1');
    assert.equal(list[0].status, 'confirmed');
    const restoredRevs = await restored.get('/providers/p1/revocations', desk);
    assert.equal(restoredRevs[0].status, 'effective');
    rmSync(directory, { recursive: true, force: true });
});
