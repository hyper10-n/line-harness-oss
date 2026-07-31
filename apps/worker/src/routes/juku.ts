import { Hono, type Context } from 'hono';
import {
  addFriendSelectionFlag,
  adjudicateJukuEntitlement,
  aggregateJukuDailySeries,
  aggregateJukuFriendAddDaily,
  aggregateJukuSeminarKpi,
  applyJukuTransition,
  archiveJukuDiagnosis,
  cancelPaymentIfUndelivered,
  claimJukuNotificationRun,
  clearJukuDuplicate,
  clearJukuSeminarIntegrityError,
  closeJukuNotificationRun,
  countJukuApplicationPersons,
  countJukuOpenSeats,
  countJukuSeminarApplicationOverlap,
  countJukuSeminarHealth,
  countJukuSeminarRows,
  countUnmatchedJukuDiagnosisByLineUser,
  emptyJukuSeminarKpi,
  ensureTagByName,
  finalizeJukuNotificationRun,
  getAccountSetting,
  findJukuAutoLinkTarget,
  flagJukuDiagnosisLineUserMismatch,
  getFormById,
  getFormSubmissionById,
  getFriendById,
  getJukuDiagnosisByExternalId,
  getJukuDiagnosisById,
  getJukuApplicationById,
  getJukuApplicationByFormSubmissionId,
  getJukuApplicationWithAnswers,
  getJukuFormSettings,
  getJukuFormSettingsList,
  getJukuMaxWaitlistRank,
  getJukuMilestoneDateBounds,
  getJukuNotificationRunById,
  getJukuSeminarRegistrationById,
  getLatestJukuNotificationTest,
  getLineAccountById,
  getPaymentById,
  getPaymentLinkByTarget,
  getTagIdsByNames,
  getTemplateById,
  jstNow,
  linkJukuDiagnosis,
  listActiveJukuNotificationRuns,
  listFriendSelectionFlags,
  listJukuActivityLog,
  listJukuApplications,
  listJukuClasses,
  listJukuDiagnosisCandidatesForLineUser,
  listJukuDiagnosisForApplication,
  listJukuNotificationsByRun,
  listJukuNotificationsForApplication,
  listJukuNotificationsForCohort,
  listJukuOrphanSubmissions,
  listJukuSeminarCohortAccounts,
  listJukuSeminarSessionStats,
  listJukuSeminarSyncConfigRows,
  listUnmatchedJukuDiagnosis,
  observeJukuMilestones,
  parseExpectedTargets,
  patchJukuApplication,
  rederiveJukuMilestones,
  recordJukuAltContact,
  removeFriendSelectionFlag,
  resolveJukuConfirmationManually,
  resolveJukuNotificationManually,
  saveJukuNotificationTest,
  saveJukuSeminarSyncConfig,
  searchJukuFriendCandidates,
  setJukuApplicationFriend,
  setJukuApplicationIntegrityError,
  toJstString,
  unarchiveJukuDiagnosis,
  unlinkJukuDiagnosis,
  updatePaymentDueAt,
  listPaymentBoardSummaries,
  listPaymentExperiencedTargetIds,
  listPaymentIntegrityErrors,
  listUnprocessedStripeEvents,
  resetStripeEventForReprocess,
  clearPaymentIntegrityError,
  resetPaymentEffects,
  listStalledPayments,
  listUnresolvedPaymentNotifications,
  confirmPaymentNotificationResult,
  listJukuDiagnosisIntegrityErrors,
  clearJukuDiagnosisIntegrityError,
  listJukuDiagnosisIntakeErrors,
  resolveJukuDiagnosisIntakeError,
  listJukuDiagnosisSendIssues,
  confirmJukuDiagnosisResultUrlSend,
  resetJukuDiagnosisResultUrlSend,
  jstOffsetFrom,
  listConfirmedExperiencedApplicationIds,
  listJukuEntitlementAdjudications,
  countPaidPaymentsForCohort,
  type PaymentBoardSummary,
  upsertJukuFormSettings,
  type JukuActivityLogInput,
  type JukuActorInput,
  type JukuApplicationListRow,
  type JukuApplicationRow,
  type JukuApplicationWithAnswers,
  type JukuClassRow,
  type JukuDiagnosisRow,
  type JukuFormSettingsRow,
  type JukuNotificationRow,
  type JukuNotificationRunRow,
  type JukuNotificationTypeCode,
} from '@line-crm/db';
import type {
  JukuApplicationStatus,
  JukuDashboardDailySeries,
  JukuDashboardFunnelStage,
  JukuDashboardPersonCount,
  JukuDashboardResponse,
  JukuSeminarCohortWindow,
  JukuSeminarIntegrityEvent,
  JukuSeminarSyncConfig,
} from '@line-crm/shared';
import { requireRole } from '../middleware/role-guard.js';
import {
  canTransition,
  checkAdminTransition,
  checkTransitionGuards,
  effectsFor,
  isSeated,
  nextStatus,
  transitionsFrom,
  type JukuTransitionAction,
} from '../services/juku-state.js';
import { reconcileDuplicates, runJukuIntake } from '../services/juku-intake.js';
import {
  DIAGNOSIS_TAG,
  attachFunnelTag,
  attachJukuApplicationStageTags,
  jukuStatusTagName,
  jukuTagName,
  reachedStatusesOf,
  seminarTagNames,
} from '../services/juku-funnel-tags.js';
import {
  issueJukuHandoffToken,
  type HandoffTokenFailureCode,
} from '../services/juku-handoff-token.js';
import {
  sendJukuDiagnosisResultUrlFor,
  syncJukuDiagnosisForLineUser,
} from '../services/juku-diagnosis-sync.js';
import {
  JUKU_SEMINAR_SYNC_STATUS_KEY,
  normalizeJstTimestamp,
  parseJukuSeminarSyncConfig,
  parseJukuSeminarSyncStatus,
  parseSeminarIntegrityEvents,
  seminarRederiveTargets,
} from '../services/juku-seminar-sync.js';
import {
  FUNNEL_TAG_WARNING,
  completeTransitionTag,
  resolveTransitionTagEffect,
} from '../services/juku-transition-tags.js';
import type { ImmediatePushContext } from '../services/immediate-first-step.js';
import {
  AUTO_VARIABLE_KEYS,
  NOTIFICATION_TARGET_STATUS,
  NOTIFICATION_TYPES,
  PAYMENT_URL_PLACEHOLDER,
  breakdownCounts,
  buildAutoVariables,
  classifyNotificationTargets,
  executeNotificationSend,
  forbiddenVariablesIn,
  hashTargets,
  hashTemplateContent,
  hashVariables,
  isCapacityBlocked,
  isSupportedTemplateType,
  missingVariableValues,
  promotionDeadlineFrom,
  renderTemplate,
  restrictedVariablesIn,
  targetSnapshotOf,
  usesPaymentUrl,
  type JukuExcludedTarget,
  type JukuNotifierApplication,
  type PaymentLinkHooks,
  type RenderedMessage,
} from '../services/juku-notifier.js';
import { resolveStripeClient } from '../services/stripe-client.js';
import {
  JUKU_TUITION_PURPOSE,
  issueJukuTuitionPaymentForApplication,
  normalizeDueAt,
  paymentLinkUrl,
  type PaymentIssueRejection,
} from '../services/payment-issue.js';
import type { Env } from '../index.js';

// 志望校選び塾 CRM の API。M1 は募集ラウンド設定、M2 で選考ボード・配席・
// 整合エラーの API を追加した。通知 (§4.3) と診断 (§4.4 の診断系) は M3/M4。
const juku = new Hono<Env>();

function actorOf(c: Context<Env>): JukuActorInput {
  const staff = c.get('staff');
  return { actorStaffId: staff?.id ?? null, actorName: staff?.name ?? 'system' };
}

// ─── 値域の検証 ───────────────────────────────────────────────────────────────
//
// CHECK 制約・FK 違反は D1 が例外にするので、素通しすると 500 になる。
// 入力起因の誤りは 400 で返す (500 は障害の合図として取っておく)。

const APPLICATION_STATUSES: JukuApplicationStatus[] = [
  'applied',
  'screening',
  'accepted',
  'confirmed',
  'waitlisted',
  'rejected',
  'promoted',
  'withdrawn',
];

const REJECTION_REASONS = ['slot', 'mismatch', 'other'] as const;
type RejectionReason = (typeof REJECTION_REASONS)[number];

const FLAG_KINDS = ['caution', 'priority'] as const;
type FlagKind = (typeof FLAG_KINDS)[number];

/** 一括で扱えるのは T2 / T4 / T5 のみ。当選 (T3) は配席が必須なので一括に載せない */
const BULK_ACTIONS: JukuTransitionAction[] = ['screen', 'waitlist', 'reject'];

const isApplicationStatus = (value: unknown): value is JukuApplicationStatus =>
  typeof value === 'string' && (APPLICATION_STATUSES as string[]).includes(value);

const isRejectionReason = (value: unknown): value is RejectionReason =>
  typeof value === 'string' && (REJECTION_REASONS as readonly string[]).includes(value);

const isFlagKind = (value: unknown): value is FlagKind =>
  typeof value === 'string' && (FLAG_KINDS as readonly string[]).includes(value);

/** 複合 FK (cohort, class_code) 違反を DB まで持ち込まない */
async function assertClassExists(
  db: D1Database,
  cohort: string,
  classCode: string,
): Promise<{ success: false; error: string } | null> {
  const classes = await listJukuClasses(db, cohort);
  return classes.some((cls) => cls.code === classCode)
    ? null
    : { success: false, error: 'この期に存在しないクラスです' };
}

function serializeFormSettings(row: JukuFormSettingsRow) {
  return {
    formId: row.form_id,
    lineAccountId: row.line_account_id,
    cohort: row.cohort,
    round: row.round,
    isOpen: Boolean(row.is_open),
  };
}

// PUT /api/juku/form-settings — 募集ラウンド設定の UPSERT
juku.put('/api/juku/form-settings', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{
      formId?: string;
      lineAccountId?: string;
      cohort?: string;
      round?: number;
      isOpen?: boolean;
    }>();

    const formId = body.formId?.trim();
    const lineAccountId = body.lineAccountId?.trim();
    const cohort = body.cohort?.trim();
    const round = body.round;

    if (!formId || !lineAccountId || !cohort) {
      return c.json(
        { success: false, error: 'formId, lineAccountId, cohort は必須です' },
        400,
      );
    }
    if (!Number.isInteger(round) || (round as number) < 1) {
      return c.json({ success: false, error: 'round は 1 以上の整数で指定してください' }, 400);
    }
    // 受付の開閉は締切の運用操作そのものなので、既定値で決めない
    if (typeof body.isOpen !== 'boolean') {
      return c.json({ success: false, error: 'isOpen は true / false で指定してください' }, 400);
    }

    const form = await getFormById(c.env.DB, formId);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    const account = await getLineAccountById(c.env.DB, lineAccountId);
    if (!account) {
      return c.json({ success: false, error: 'LINE account not found' }, 404);
    }

    // 応募が 1 件でもあるフォームで期・ラウンド・OA を変えられないことは
    // upsert の UPDATE 文自体が条件として持つ (件数確認との 2 手にしない)
    const saved = await upsertJukuFormSettings(c.env.DB, {
      formId,
      lineAccountId,
      cohort,
      round: round as number,
      isOpen: body.isOpen,
    });

    if (!saved.ok) {
      return c.json(
        {
          success: false,
          error:
            '応募が既にあるフォームでは 期・ラウンド・配信アカウント を変更できません (受付停止のみ変更可)。期・ラウンドを変えるときは新しいフォームを作成してください',
        },
        400,
      );
    }

    return c.json({ success: true, data: serializeFormSettings(saved.row) });
  } catch (err) {
    // UNIQUE(cohort, round) = 「1 募集ラウンド = 1 フォーム」の DB 保証
    if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
      return c.json(
        { success: false, error: 'この期・ラウンドには既に別のフォームが登録されています' },
        409,
      );
    }
    console.error('PUT /api/juku/form-settings error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 応募の遷移 (§4.1 / §4.2) ────────────────────────────────────────────────

/** 補欠化ガードが見る回答値。回答 JSON から取り出す */
function waitlistOptOf(application: JukuApplicationWithAnswers): string | null {
  try {
    const answers = JSON.parse(application.answers || '{}') as Record<string, unknown>;
    const value = answers.waitlist_opt;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

function serializeApplicationState(application: JukuApplicationWithAnswers) {
  return {
    id: application.id,
    status: application.status,
    classCode: application.class_code,
    waitlistRank: application.waitlist_rank,
    rejectionReason: application.rejection_reason,
    rev: application.rev,
  };
}

// ─── 集客ファネルのタグ付与フック (ファネル実装要件定義書 §5.3) ───────────────

function pushContextOf(c: Context<Env>): ImmediatePushContext {
  return {
    defaultAccessToken: c.env.LINE_CHANNEL_ACCESS_TOKEN,
    workerUrl: c.env.WORKER_URL,
  };
}

const FUNNEL_MILESTONE_WARNING =
  '日次推移の記録が完了していません。次回の自動修復で補われます';

async function submissionCreatedAtOf(
  db: D1Database,
  formSubmissionId: string,
): Promise<string | null> {
  const row = await db
    .prepare(`SELECT created_at FROM form_submissions WHERE id = ?`)
    .bind(formSubmissionId)
    .first<{ created_at: string }>();
  return row?.created_at ?? null;
}

/**
 * 遡及紐づけ後の機械導出タグ + applied milestone (§5.3 / §6)。
 *
 * 再判定の結果が有効応募でなければ何もしない — 現行 link-friend は再判定に失敗
 * しても紐づけ自体を成功扱いにするため、確認なしだと無効応募へタグが付く。
 */
async function recordLinkedApplicationFunnel(
  c: Context<Env>,
  application: JukuApplicationWithAnswers,
): Promise<string[]> {
  const friendId = application.friend_id;
  if (!friendId || application.duplicate_kind !== null) return [];

  const warnings: string[] = [];

  try {
    await attachJukuApplicationStageTags(c.env.DB, application, { push: pushContextOf(c) });
  } catch (err) {
    console.error('juku link-friend funnel tag error:', err);
    warnings.push(FUNNEL_TAG_WARNING);
  }

  try {
    // 提出日に遡って記録する (Phase 1 §4-4)
    const submittedAt = await submissionCreatedAtOf(c.env.DB, application.form_submission_id);
    if (submittedAt) {
      await observeJukuMilestones(c.env.DB, application.line_account_id, [
        {
          cohort: application.cohort,
          stage: 'applied',
          subjectKey: friendId,
          reachedAt: submittedAt,
        },
      ]);
    }
  } catch (err) {
    console.error('juku link-friend milestone error:', err);
    warnings.push(FUNNEL_MILESTONE_WARNING);
  }

  return warnings;
}

/**
 * 診断結果が friend に解決されたときの `診断_受診済み` (§5.3)。
 *
 * 紐づけのコミット〜pending INSERT 間のクラッシュは現在状態から導出可能
 * (紐づけ済みの結果が残る) なので、遷移タグのようなバッチ同梱は要らない —
 * 自己修復が回収する。
 */
async function attachDiagnosisTag(c: Context<Env>, friendId: string | null): Promise<string[]> {
  if (!friendId) return [];

  try {
    const tagId = await ensureTagByName(c.env.DB, DIAGNOSIS_TAG);
    await attachFunnelTag(c.env.DB, friendId, tagId, { push: pushContextOf(c) });
    return [];
  } catch (err) {
    console.error('juku diagnosis tag attach error:', err);
    return [FUNNEL_TAG_WARNING];
  }
}

/** 紐づけ解除で根拠を失った applied milestone を追随させる (§6 ③) */
async function rederiveAppliedMilestone(
  db: D1Database,
  lineAccountId: string,
  cohort: string,
  friendId: string,
): Promise<string[]> {
  try {
    await rederiveJukuMilestones(db, lineAccountId, [
      { cohort, stage: 'applied', subjectKey: friendId },
    ]);
    return [];
  } catch (err) {
    console.error('juku unlink-friend milestone error:', err);
    return [FUNNEL_MILESTONE_WARNING];
  }
}

// GET /api/juku/transitions/:id — 許可遷移集合 (UI はこれを描画する)
juku.get('/api/juku/transitions/:id', async (c) => {
  try {
    const id = c.req.param('id')!;
    const application = await getJukuApplicationWithAnswers(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }

    const waitlistOpt = waitlistOptOf(application);
    const actions = transitionsFrom(application.status).map((action) => {
      const to = nextStatus(application.status, action);
      const guard = checkTransitionGuards(to, { waitlistOpt });
      return {
        action,
        to,
        // ガードは「配席・理由を添えれば通る」ものと「そもそも対象外」を区別する。
        // 補欠希望なしの T4 だけは入力では解消できないので選択させない
        allowed: guard?.code !== 'waitlist_opt_out',
        requiresClassCode: guard?.code === 'seat_required',
        requiresRejectionReason: guard?.code === 'rejection_reason_required',
        blockedReason: guard?.code === 'waitlist_opt_out' ? guard.message : null,
      };
    });

    return c.json({
      success: true,
      data: { ...serializeApplicationState(application), transitions: actions },
    });
  } catch (err) {
    console.error('GET /api/juku/transitions/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/applications/:id/transition — 通常遷移 (staff 可) / 任意遷移 (owner・admin)
juku.post('/api/juku/applications/:id/transition', async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{
      action?: JukuTransitionAction;
      adminTarget?: JukuApplicationStatus;
      classCode?: string | null;
      reason?: string | null;
      rejectionReason?: 'slot' | 'mismatch' | 'other' | null;
      expectedRev?: string;
    }>();

    if (!body.expectedRev) {
      return c.json({ success: false, error: 'expectedRev は必須です' }, 400);
    }

    const application = await getJukuApplicationWithAnswers(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    // 重複扱いの応募は一覧・一括と同じくロックする (行内コントロールと同じ制限を
    // 単一遷移 API でも効かせる — screens §0-E)
    if (application.duplicate_kind) {
      return c.json(
        { success: false, error: '重複扱いの応募は選考操作の対象外です', code: 'duplicate_locked' },
        400,
      );
    }
    if (body.classCode !== undefined && body.classCode !== null) {
      const classError = await assertClassExists(c.env.DB, application.cohort, body.classCode);
      if (classError) return c.json(classError, 400);
    }
    if (body.rejectionReason != null && !isRejectionReason(body.rejectionReason)) {
      return c.json({ success: false, error: '落選理由の値が不正です' }, 400);
    }

    const guardInput = {
      classCode: body.classCode,
      rejectionReason: body.rejectionReason,
      reason: body.reason,
      waitlistOpt: waitlistOptOf(application),
      currentClassCode: application.class_code,
    };

    let toStatus: JukuApplicationStatus;
    if (body.adminTarget) {
      // 任意遷移はエンドポイント全体ではなくここで権限を見る
      // (staff の通常遷移を塞がないため)
      const staff = c.get('staff');
      if (!staff || (staff.role !== 'owner' && staff.role !== 'admin')) {
        return c.json({ success: false, error: 'この操作には owner 権限が必要です' }, 403);
      }
      if (!isApplicationStatus(body.adminTarget)) {
        return c.json({ success: false, error: '遷移先の状態が不正です' }, 400);
      }
      const guard = checkAdminTransition(application.status, body.adminTarget, guardInput);
      if (guard) {
        return c.json({ success: false, error: guard.message, code: guard.code }, 400);
      }
      toStatus = body.adminTarget;
    } else {
      if (!body.action) {
        return c.json({ success: false, error: 'action は必須です' }, 400);
      }
      if (!canTransition(application.status, body.action)) {
        return c.json(
          { success: false, error: 'この状態からは実行できない操作です', code: 'invalid_transition' },
          400,
        );
      }
      toStatus = nextStatus(application.status, body.action);
      const guard = checkTransitionGuards(toStatus, guardInput);
      if (guard) {
        return c.json({ success: false, error: guard.message, code: guard.code }, 400);
      }
    }

    const staff = c.get('staff');
    const tagEffect = await resolveTransitionTagEffect(c.env.DB, application, toStatus);
    const { applied, tagPendingClaimed } = await applyJukuTransition(c.env.DB, {
      id,
      expectedRev: body.expectedRev,
      toStatus,
      effects: effectsFor(application.status, toStatus, {
        // 任意遷移では「席を書くのは明示指定されたときだけ」に揃える。ガードが
        // 既存配席を根拠に指定の省略を許した以上、書き込み側も既存値を維持する
        // 必要がある (当選系は既定で setClassCode=true なので、揃えないと
        // 指定の無い null で既存の配席を消す)
        forceSetClassCode:
          Boolean(body.adminTarget) && isSeated(toStatus) && Boolean(body.classCode),
        keepExistingClassCode: Boolean(body.adminTarget) && !body.classCode,
      }),
      cohort: application.cohort,
      currentWaitlistRank: application.waitlist_rank,
      classCode: body.classCode ?? null,
      rejectionReason: body.rejectionReason ?? null,
      reason: body.reason ?? null,
      actorStaffId: staff?.id ?? null,
      actorName: staff?.name ?? 'system',
      detail: JSON.stringify({
        from: application.status,
        to: toStatus,
        admin: Boolean(body.adminTarget),
        classCode: body.classCode ?? null,
      }),
      tagEffect: tagEffect.effect,
    });

    const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    if (!applied) {
      // 楽観競合。UI が最新を取り直して再試行できるよう現在値を返す
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }

    const warnings = [
      ...tagEffect.warnings,
      ...(await completeTransitionTag(
        c.env.DB,
        tagEffect.effect,
        tagPendingClaimed,
        pushContextOf(c),
      )),
    ];

    return c.json({ success: true, data: serializeApplicationState(latest), warnings });
  } catch (err) {
    console.error('POST /api/juku/applications/:id/transition error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 回答の読み出し (screens §1-2 / §2-4) ─────────────────────────────────────

/** 記述量の信号に使う長文 6 問 (screens §1-4) */
const LONG_ANSWER_KEYS = [
  'motivation',
  'concern',
  'goal_after_course',
  'goal_after_exam',
  'diversity_view',
  'group_stance',
] as const;

const MOTIVATION_EXCERPT_LENGTH = 60;
/** この選択肢だけが「同業ではない」。他はすべて特記バッジの対象 (screens §1-2 A2) */
const INDUSTRY_CLEAR_OPTION = '小学校受験・幼児教育・教育支援事業には関わっていません';
const WEBINAR_UNWATCHED_OPTION = 'まだ視聴していない';
/** 受付確認が 'pending' のまま放置されたと判断するまでの猶予 (§4.4) */
const PENDING_CONFIRMATION_GRACE_MS = 10 * 60 * 1000;

/**
 * 受付確認の放置判定の基準時刻。created_at は JST の ISO 文字列で保存されるので、
 * 比較相手も JST で作る (UTC の toISOString と突き合わせると 9 時間ぶんずれ、
 * 猶予 10 分のつもりが実質 9 時間 10 分になる)。
 */
function pendingConfirmationCutoff(): string {
  return toJstString(new Date(Date.now() - PENDING_CONFIRMATION_GRACE_MS));
}

/**
 * 整合エラーの 3 分類 (§4.4):
 *   (a) integrity_error 持ち = 受付処理の部分失敗
 *   (b) 受付確認が 'pending' のまま猶予を超えた (status は問わない)
 *   (c) 受付確認が 'sending' = 送信状態不明
 * 未紐づけ応募は受付確認の宛先が無く 'pending' のままが正常なので (b) から外す。
 *
 * サマリーバーのバッジと整合エラー一覧が同じ母集団を数えるよう、判定はこの
 * 述語 1 か所に閉じる (SQL と TS に規則を分けて持つと必ず食い違う)。
 */
/**
 * 重複再構成の失敗を整合エラーとして残す。
 *
 * 再構成は「群の全体を読んで全員を書き換える」操作なので、割り込みで競合すると
 * 例外になる。呼び出し元 (紐づけ・解除・重複解除) の主処理は既に成功しているため
 * 500 を返して無かったことにはできない。積み残しを記録し、受付処理の再実行から
 * 拾い直せるようにする。
 *
 * `previousFriendId` は解除のときだけ渡す。解除された応募はもうその群に属さず、
 * 再実行の通常経路 (自分の friend_id での再構成) では相手にたどり着けないため。
 * 紐づけ・重複解除では応募自身が対象の群にいるので通常経路で復旧できる。
 */
async function recordReconcileFailure(
  db: D1Database,
  applicationId: string,
  err: unknown,
  previousFriendId?: string,
): Promise<string> {
  const message = err instanceof Error ? err.message : String(err);
  await setJukuApplicationIntegrityError(
    db,
    applicationId,
    JSON.stringify({
      at: toJstString(new Date()),
      failures: [
        {
          step: 'duplicate',
          error: message,
          ...(previousFriendId ? { previousFriendId } : {}),
        },
      ],
    }),
  );
  return message;
}

const RECONCILE_WARNING =
  '重複判定の再構成に失敗しました。整合エラー一覧から再実行してください';

/**
 * 紐づけ解除で積み残した重複再構成の相手 (解除前の友だち)。unlink が失敗を
 * integrity_error に書き、受付処理の再実行がここから読んで再構成をやり直す。
 */
function pendingDuplicateFriendId(integrityError: string | null): string | null {
  if (!integrityError) return null;
  try {
    const parsed = JSON.parse(integrityError) as {
      failures?: Array<{ step?: string; previousFriendId?: string }>;
    };
    const failure = (parsed.failures ?? []).find(
      (f) => f.step === 'duplicate' && typeof f.previousFriendId === 'string',
    );
    return failure?.previousFriendId ?? null;
  } catch {
    return null;
  }
}

function isIntegrityFlagged(row: JukuApplicationListRow, cutoff: string): boolean {
  if (row.integrity_error) return true;
  if (row.confirmation_status === 'sending') return true;
  return (
    row.confirmation_status === 'pending' &&
    row.friend_id !== null &&
    row.created_at < cutoff
  );
}

function parseAnswers(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function answerText(answers: Record<string, unknown>, key: string): string | null {
  const value = answers[key];
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') return String(value);
  return null;
}

function answerList(answers: Record<string, unknown>, key: string): string[] {
  const value = answers[key];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  const text = answerText(answers, key);
  return text ? [text] : [];
}

/**
 * 希望クラスの回答は `A1｜月曜12:00〜13:15｜10/5・…` の選択肢原文で保存される。
 * 配席・充足数はクラスコードで突き合わせるので先頭のコードだけを取り出す。
 */
function classCodeOf(value: string | null): string | null {
  if (!value) return null;
  const code = value.split('｜')[0]?.trim();
  return code || null;
}

// ─── 一覧行の射影 (15 列) ─────────────────────────────────────────────────────

interface BoardApplication {
  id: string;
  cohort: string;
  round: number;
  lineAccountId: string;
  status: JukuApplicationStatus;
  classCode: string | null;
  waitlistRank: number | null;
  rejectionReason: string | null;
  note: string | null;
  rev: string;
  duplicateOf: string | null;
  duplicateKind: 'old' | 'new' | null;
  duplicateCleared: boolean;
  promotionDeadline: string | null;
  integrityError: string | null;
  confirmationStatus: string;
  friendId: string | null;
  friendDisplayName: string | null;
  friendIsFollowing: boolean | null;
  /** 応募日時。回答が保存された時刻が正 (再実行で作られた応募行の時刻ではない) */
  submittedAt: string;
  createdAt: string;
  updatedAt: string;
  applicantName: string | null;
  furigana: string | null;
  email: string | null;
  phone: string | null;
  childEntryYear: string | null;
  /** 児童情報。一覧では出さないが、紐づけ解消の候補行が別児童を見分けるのに要る
   *  (screens §5-2) */
  childAge: string | null;
  childGender: string | null;
  prepStatus: string[];
  prepStatusNote: string | null;
  classChoices: (string | null)[];
  busTour: string | null;
  waitlistOpt: string | null;
  motivationExcerpt: string | null;
  motivationTruncated: boolean;
  longAnswerLength: number;
  industryCheck: string | null;
  isIndustryFlagged: boolean;
  isWebinarUnwatched: boolean;
  selectionFlags: string[];
  diagnosis: {
    id: string;
    takenAt: string | null;
    typeName: string | null;
    hasQualityFlag: boolean;
    total: number;
    linkKind: string | null;
  } | null;
  /** この応募の友だちの結果が未突合プールにいる件数 (screens §1-5 の `未突合` バッジ) */
  unmatchedCandidateCount: number;
  notifications: Array<{ type: string; result: string; createdAt: string }>;
  /** live 行の決済サマリ (§12-1)。live 行が無ければ null = 未発行 */
  payment: {
    id: string;
    status: string;
    dueAt: string;
    paidAt: string | null;
    linkIssued: boolean;
    linkRevoked: boolean;
  } | null;
  /**
   * 未入金のまま手動 confirm しようとしている状態の警告 (§12-1)。
   * 手動 confirm 自体は override 契約として許すが、黙って通さない
   */
  unpaidConfirmWarning: boolean;
  /**
   * 資格喪失の裁定待ち (§12-1)。confirmed 経験あり・現在非 confirmed・未 revoke。
   * entitlement は裁定まで `confirmed` を返し続ける (§10-1) ため、運営が裁定の
   * 要否に気づくための導線
   */
  entitlementAdjudicationPending: boolean;
}

interface BoardRow {
  raw: JukuApplicationListRow;
  answers: Record<string, unknown>;
  view: BoardApplication;
  /** 第1希望のクラスコード。第1希望需要・フィルタの両方がこの値を見る */
  firstChoiceCode: string | null;
  choiceCodes: string[];
}

/**
 * 診断ペイロードから一覧セルが要る 2 点だけを取り出す (全文は詳細でのみ返す)。
 *
 * schemaVersion 2 で読む先が変わった (docs/50 §5-2):
 *   - 旧 `typeName` (FamilyPersona 系) は**提供されない**。見出しは
 *     `reading.tension.title` で組み直す。`synthesis` は段落なので**流用しない** —
 *     一覧セルに入れると生文の切り出しになり、要約として読めないラベルになる
 *   - 品質は `answerQuality.insincere` から `guardPassed` へ。ガード該当は診断側で
 *     受診が成立しないので実データは基本 true だが、契約の自己記述として届くので
 *     「false なら要確認」で読む。**旧キーのまま放置すると存在しないキーを見て
 *     ボードの `quality` フィルタが恒久的に空振りする** (§17 の回帰境界)
 */
function diagnosisSummary(row: JukuApplicationListRow) {
  if (!row.diagnosis_id) return null;
  const payload = parseAnswers(row.diagnosis_payload);
  const quality = payload.answerQuality;
  const hasQualityFlag =
    typeof quality === 'object' && quality !== null
      ? (quality as Record<string, unknown>).guardPassed === false
      : false;
  const reading =
    typeof payload.reading === 'object' && payload.reading !== null
      ? (payload.reading as Record<string, unknown>)
      : {};
  const tension =
    typeof reading.tension === 'object' && reading.tension !== null
      ? (reading.tension as Record<string, unknown>)
      : {};
  const heading =
    typeof tension.title === 'string' && tension.title.trim() ? tension.title.trim() : null;
  return {
    id: row.diagnosis_id,
    takenAt: row.diagnosis_taken_at,
    typeName: heading,
    hasQualityFlag,
    total: row.diagnosis_total ?? 0,
    linkKind: row.diagnosis_link_kind,
  };
}

export function toBoardRow(
  row: JukuApplicationListRow,
  /** LINE userId ごとの未突合件数。渡されない経路 (通知・配席) はバッジを使わない */
  unmatchedByLineUser?: Map<string, number>,
  /**
   * 決済まわりの一括取得結果 (判断 #22 — 応募ごとの追加照会 = N+1 は予算を圧迫
   * するので呼び出し側が 1 文で集めて渡す)。渡されない経路は決済列を出さない
   */
  paymentContext?: {
    byTarget: Map<string, PaymentBoardSummary>;
    confirmedExperienced: Set<string>;
    /** 決済行が 1 本でも存在する応募 (F13 導入以降の判別。§12-1 の誤警告除外) */
    paymentExperienced: Set<string>;
  },
): BoardRow {
  const answers = parseAnswers(row.answers);
  const motivation = answerText(answers, 'motivation');
  const longAnswerLength = LONG_ANSWER_KEYS.reduce(
    (sum, key) => sum + (answerText(answers, key)?.length ?? 0),
    0,
  );
  const industryCheck = answerText(answers, 'industry_check');
  const choices = [1, 2, 3].map((n) => answerText(answers, `class_choice_${n}`));
  const choiceCodes = choices
    .map((choice) => classCodeOf(choice))
    .filter((code): code is string => code !== null);

  let notifications: BoardApplication['notifications'] = [];
  try {
    const parsed = JSON.parse(row.notifications_json || '[]') as unknown;
    if (Array.isArray(parsed)) notifications = parsed as BoardApplication['notifications'];
  } catch {
    notifications = [];
  }

  const payment = paymentContext?.byTarget.get(row.id) ?? null;

  const view: BoardApplication = {
    id: row.id,
    cohort: row.cohort,
    round: row.round,
    lineAccountId: row.line_account_id,
    status: row.status,
    classCode: row.class_code,
    waitlistRank: row.waitlist_rank,
    rejectionReason: row.rejection_reason,
    note: row.note,
    rev: row.rev,
    duplicateOf: row.duplicate_of,
    duplicateKind: row.duplicate_kind,
    duplicateCleared: Boolean(row.duplicate_cleared),
    promotionDeadline: row.promotion_deadline,
    integrityError: row.integrity_error,
    confirmationStatus: row.confirmation_status,
    friendId: row.friend_id,
    friendDisplayName: row.friend_display_name,
    friendIsFollowing:
      row.friend_is_following === null ? null : Boolean(row.friend_is_following),
    submittedAt: row.submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    applicantName: answerText(answers, 'applicant_name'),
    furigana: answerText(answers, 'furigana'),
    email: answerText(answers, 'email'),
    phone: answerText(answers, 'phone'),
    childEntryYear: answerText(answers, 'child_entry_year'),
    childAge: answerText(answers, 'child_age'),
    childGender: answerText(answers, 'child_gender'),
    prepStatus: answerList(answers, 'prep_status'),
    prepStatusNote: answerText(answers, 'prep_status_note'),
    classChoices: choices,
    busTour: answerText(answers, 'bus_tour'),
    waitlistOpt: answerText(answers, 'waitlist_opt'),
    motivationExcerpt: motivation ? motivation.slice(0, MOTIVATION_EXCERPT_LENGTH) : null,
    motivationTruncated: (motivation?.length ?? 0) > MOTIVATION_EXCERPT_LENGTH,
    longAnswerLength,
    industryCheck,
    isIndustryFlagged: industryCheck !== null && industryCheck !== INDUSTRY_CLEAR_OPTION,
    isWebinarUnwatched: answerText(answers, 'webinar_status') === WEBINAR_UNWATCHED_OPTION,
    selectionFlags: (row.flag_kinds ?? '').split(',').filter(Boolean),
    diagnosis: diagnosisSummary(row),
    unmatchedCandidateCount: row.friend_line_user_id
      ? (unmatchedByLineUser?.get(row.friend_line_user_id) ?? 0)
      : 0,
    notifications,
    payment: payment
      ? {
          id: payment.payment_id,
          status: payment.status,
          dueAt: payment.due_at,
          paidAt: payment.paid_at,
          linkIssued: payment.link_issued === 1,
          linkRevoked: payment.link_revoked === 1,
        }
      : null,
    // 入金済み (paid) でない応募を confirmed にしている = override 中。
    // **決済行が存在する応募だけ警告する** — F13 導入前の confirmed は payments 行が
    // 無く、除外しないと全件が「未入金で確定」の誤警告になる (payment は live 行だけを
    // 拾うので paid でも refunded でも「行の存在」は paymentExperienced で見る)
    unpaidConfirmWarning:
      row.status === 'confirmed' &&
      (paymentContext?.paymentExperienced.has(row.id) ?? false) &&
      payment?.status !== 'paid',
    // **決済行が存在する応募だけ裁定待ちにする** (同上)。entitlement_revoked_at は
    // 新規列で全行 NULL のため、除外しないと過去に確定→辞退した応募が一斉に裁定待ちになり
    // 破壊的操作「受講資格を失わせる」ボタンが並ぶ。entitlement は決済で得るものなので
    // payments 行の有無が F13 以降の entitlement 対象かの判別になる
    entitlementAdjudicationPending:
      row.status !== 'confirmed' &&
      row.entitlement_revoked_at === null &&
      (paymentContext?.paymentExperienced.has(row.id) ?? false) &&
      (paymentContext?.confirmedExperienced.has(row.id) ?? false),
  };

  return { raw: row, answers, view, firstChoiceCode: classCodeOf(choices[0]), choiceCodes };
}

// ─── 件数の分母 (screens §0-E / §3-3 / spec §7.4.2) ────────────────────────────
//
// 3 つの分母を混同しないこと:
//   - 一覧の「128 件中 12 件」  = 表示スコープ (重複(旧) の表示トグルを反映)
//   - サマリーの状態別件数       = 常に重複(旧) を除いたスコープ
//   - クラスの n/4・空席・超過   = 当選系 3 状態の配席のみ (仮置きは数えない)
// 充足数の算出をここ 1 か所に閉じておかないと、サマリーバーの空席数と配席
// ボードの n/4 が食い違う。

const isDuplicateOld = (row: BoardRow): boolean => row.raw.duplicate_kind === 'old';
/** 未決定 = そのクラスを第1希望にしていて選考がまだ終わっていない (screens §3-3) */
const UNDECIDED_STATUSES: JukuApplicationStatus[] = ['applied', 'screening'];

export interface JukuClassStat {
  cohort: string;
  code: string;
  weekdayTime: string;
  schedule: string;
  capacity: number;
  /** 当選系 3 状態の配席数。仮置きは含まない */
  filled: number;
  /** 当選系以外の状態で配席だけある人数 (4 席の枠外) */
  provisional: number;
  emptySeats: number;
  isOver: boolean;
  /** そのクラスを第1希望にしている未決定 (応募・選考中) の人数 */
  firstChoicePending: number;
}

/**
 * クラス統計。母集団は「重複(旧) を除いた行」= サマリーバーと同じスコープ。
 * 一覧 API と GET /api/juku/classes の両方がこの関数を通る。
 */
export function buildClassStats(classes: JukuClassRow[], scope: BoardRow[]): JukuClassStat[] {
  return classes.map((cls) => {
    let filled = 0;
    let provisional = 0;
    let firstChoicePending = 0;
    for (const row of scope) {
      if (row.raw.class_code === cls.code) {
        if (isSeated(row.raw.status)) filled += 1;
        else provisional += 1;
      }
      if (
        row.firstChoiceCode === cls.code &&
        UNDECIDED_STATUSES.includes(row.raw.status)
      ) {
        firstChoicePending += 1;
      }
    }
    return {
      cohort: cls.cohort,
      code: cls.code,
      weekdayTime: cls.weekday_time,
      schedule: cls.schedule,
      capacity: cls.capacity,
      filled,
      provisional,
      emptySeats: Math.max(0, cls.capacity - filled),
      isOver: filled > cls.capacity,
      firstChoicePending,
    };
  });
}

function buildSummary(
  scope: BoardRow[],
  classStats: JukuClassStat[],
  /**
   * 期内の実際の最大順位。補欠順位は期全体で 1 本の梯子で、重複(旧) の行も
   * 段を占めるため、サマリーの waitlistCount (重複(旧) を除いた件数) では
   * 末尾を表せない。UI の ▲▼ の端判定と直接入力のクランプはこの値を使う
   */
  maxWaitlistRank: number,
  /** 応募行が作られなかった受付済み回答。一覧に現れないのでここで足す */
  orphanCount: number,
  /** 未突合プールの総件数。診断結果は期を持たないので期で絞らない */
  unmatchedDiagnosisCount: number,
) {
  const statuses: Record<string, number> = {
    applied: 0,
    screening: 0,
    accepted: 0,
    confirmed: 0,
    waitlisted: 0,
    rejected: 0,
    promoted: 0,
    withdrawn: 0,
  };
  const cutoff = pendingConfirmationCutoff();
  let unlinked = 0;
  let integrity = orphanCount;
  for (const row of scope) {
    statuses[row.raw.status] = (statuses[row.raw.status] ?? 0) + 1;
    if (!row.raw.friend_id) unlinked += 1;
    if (isIntegrityFlagged(row.raw, cutoff)) integrity += 1;
  }
  return {
    total: scope.length,
    statuses,
    unlinkedCount: unlinked,
    integrityCount: integrity,
    waitlistCount: statuses.waitlisted,
    maxWaitlistRank,
    emptySeats: classStats.reduce((sum, c) => sum + c.emptySeats, 0),
    overCapacityClasses: classStats.filter((c) => c.isOver).map((c) => c.code),
    unmatchedDiagnosisCount,
  };
}

// ─── フィルタ (screens §1-3 の 9 フィルタ + 検索 + 並び替え) ────────────────────

interface BoardFilters {
  /** 募集ラウンド。null = すべて */
  round: number | null;
  statuses: string[];
  classCodes: string[];
  diagnosis: string;
  linked: string;
  waitlistOpt: string;
  marks: string[];
  choiceClass: string | null;
  choiceScope: string;
  search: string;
  sort: string;
}

function readFilters(url: URL, round: number | null): BoardFilters {
  const list = (key: string): string[] =>
    (url.searchParams.get(key) ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  return {
    round,
    statuses: list('status'),
    classCodes: list('classCode'),
    diagnosis: url.searchParams.get('diagnosis') ?? 'all',
    linked: url.searchParams.get('linked') ?? 'all',
    waitlistOpt: url.searchParams.get('waitlistOpt') ?? 'all',
    marks: list('marks'),
    choiceClass: url.searchParams.get('choiceClass'),
    choiceScope: url.searchParams.get('choiceScope') ?? 'any',
    search: (url.searchParams.get('q') ?? '').trim().toLowerCase(),
    sort: url.searchParams.get('sort') ?? 'submitted_desc',
  };
}

function matchesFilters(row: BoardRow, f: BoardFilters): boolean {
  if (f.round !== null && row.raw.round !== f.round) return false;
  if (f.statuses.length > 0 && !f.statuses.includes(row.raw.status)) return false;

  if (f.classCodes.length > 0) {
    const code = row.raw.class_code ?? 'unassigned';
    if (!f.classCodes.includes(code)) return false;
  }

  if (f.diagnosis === 'done' && !row.view.diagnosis) return false;
  if (f.diagnosis === 'none' && row.view.diagnosis) return false;
  if (f.diagnosis === 'quality' && !row.view.diagnosis?.hasQualityFlag) return false;
  if (f.diagnosis === 'unmatched' && row.view.unmatchedCandidateCount === 0) return false;

  if (f.linked === 'unlinked' && row.raw.friend_id) return false;

  if (f.waitlistOpt === 'yes' && row.view.waitlistOpt !== '希望する') return false;
  if (f.waitlistOpt === 'no' && row.view.waitlistOpt !== '希望しない') return false;

  for (const mark of f.marks) {
    if (mark === 'industry' && !row.view.isIndustryFlagged) return false;
    if (mark === 'unwatched' && !row.view.isWebinarUnwatched) return false;
    if (mark === 'duplicate' && !row.raw.duplicate_kind) return false;
    if (mark === 'caution' && !row.view.selectionFlags.includes('caution')) return false;
  }

  if (f.choiceClass) {
    const matched =
      f.choiceScope === 'first'
        ? row.firstChoiceCode === f.choiceClass
        : row.choiceCodes.includes(f.choiceClass);
    if (!matched) return false;
  }

  if (f.search) {
    const haystack = [
      row.view.applicantName,
      row.view.furigana,
      row.view.email,
      row.view.phone,
      row.view.friendDisplayName,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(f.search)) return false;
  }

  return true;
}

function sortRows(rows: BoardRow[], sort: string): BoardRow[] {
  const byText = (a: string | null, b: string | null): number =>
    (a ?? '').localeCompare(b ?? '', 'ja');
  const sorted = [...rows];
  switch (sort) {
    case 'submitted_asc':
      sorted.sort((a, b) => a.view.submittedAt.localeCompare(b.view.submittedAt));
      break;
    case 'furigana':
      sorted.sort((a, b) => byText(a.view.furigana, b.view.furigana));
      break;
    case 'entry_year':
      sorted.sort((a, b) => byText(a.view.childEntryYear, b.view.childEntryYear));
      break;
    case 'first_choice':
      sorted.sort((a, b) => byText(a.firstChoiceCode, b.firstChoiceCode));
      break;
    case 'waitlist_rank':
      // 順位なしは末尾。補欠リストの並びをそのまま出すためのキー
      sorted.sort(
        (a, b) =>
          (a.raw.waitlist_rank ?? Number.MAX_SAFE_INTEGER) -
          (b.raw.waitlist_rank ?? Number.MAX_SAFE_INTEGER),
      );
      break;
    default:
      sorted.sort((a, b) => b.view.submittedAt.localeCompare(a.view.submittedAt));
  }
  return sorted;
}

// ─── 期の解決 ────────────────────────────────────────────────────────────────

interface CohortScope {
  cohort: string;
  cohorts: string[];
  settings: JukuFormSettingsRow[];
}

/**
 * 期は募集ラウンド設定が持つ。指定が無ければ最新の期を既定にする
 * (画面は毎回 cohort を知らないまま開かれるため)。
 */
async function resolveCohort(db: D1Database, requested: string | null): Promise<CohortScope> {
  const settings = await getJukuFormSettingsList(db);
  const cohorts = [...new Set(settings.map((s) => s.cohort))];
  const cohort = requested?.trim() || cohorts[0] || '';
  return { cohort, cohorts, settings };
}

/**
 * 診断連携の状態 (§2.3)。キーが未作成 = I/F 未開通なので null を返し、
 * 画面は帯を出さない (「停止中」と表示しない)。
 */
async function readDiagnosisSyncStatus(
  db: D1Database,
  settings: JukuFormSettingsRow[],
  cohort: string,
): Promise<unknown | null> {
  const accountId = settings.find((s) => s.cohort === cohort)?.line_account_id;
  if (!accountId) return null;
  const raw = await getAccountSetting(db, accountId, 'juku_diagnosis_sync_status');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// ─── GET /api/juku/applications — 一覧集約 (§4.1) ─────────────────────────────

juku.get('/api/juku/applications', async (c) => {
  try {
    const url = new URL(c.req.url);
    const { cohort, cohorts, settings } = await resolveCohort(
      c.env.DB,
      url.searchParams.get('cohort'),
    );
    const roundParam = url.searchParams.get('round');
    const round = roundParam && roundParam !== 'all' ? Number(roundParam) : null;
    // 0 や負数を素通しすると、400 も出ないまま常に 0 件になる (無音の空振り)
    if (round !== null && (!Number.isInteger(round) || round < 1)) {
      return c.json({ success: false, error: 'round は 1 以上の整数で指定してください' }, 400);
    }
    const includeDuplicateOld = url.searchParams.get('includeDuplicateOld') === '1';

    const classes = await listJukuClasses(c.env.DB, cohort);
    // 診断結果は期を持たない (突合キーは LINE userId) ので、未突合プールは期で
    // 絞らずに集計する
    const unmatchedGroups = await countUnmatchedJukuDiagnosisByLineUser(c.env.DB);
    const unmatchedByLineUser = new Map(
      unmatchedGroups
        .filter((g): g is { line_user_id: string; total: number } => g.line_user_id !== null)
        .map((g) => [g.line_user_id, g.total]),
    );
    const unmatchedTotal = unmatchedGroups.reduce((sum, g) => sum + g.total, 0);

    // 母集団は常に期の全件。募集ラウンドは表示のフィルタであって集計の単位では
    // ない — 席は期で 1 つなので、ラウンドで絞ると他ラウンドが埋めた席が見えなく
    // なり、定員超過の検知が壊れる
    // 決済サマリと confirmed 経験は cohort 分を**各 1 文**で集める (判断 #22)。
    // 応募ごとに引くと N+1 でサブリクエスト予算を食い潰す
    const rawRows = cohort ? await listJukuApplications(c.env.DB, { cohort }) : [];
    const paymentContext = cohort
      ? {
          byTarget: new Map(
            (
              await listPaymentBoardSummaries(
                c.env.DB,
                JUKU_TUITION_PURPOSE,
                rawRows.map((row) => row.id),
              )
            ).map((summary) => [summary.target_id, summary] as const),
          ),
          confirmedExperienced: await listConfirmedExperiencedApplicationIds(c.env.DB, cohort),
          paymentExperienced: await listPaymentExperiencedTargetIds(
            c.env.DB,
            JUKU_TUITION_PURPOSE,
            rawRows.map((row) => row.id),
          ),
        }
      : undefined;
    const rows = rawRows.map((row) => toBoardRow(row, unmatchedByLineUser, paymentContext));

    // サマリーとクラス統計は表示トグルに関係なく重複(旧) を除く (§0-E)
    const summaryScope = rows.filter((row) => !isDuplicateOld(row));
    const classStats = buildClassStats(classes, summaryScope);
    const summary = buildSummary(
      summaryScope,
      classStats,
      cohort ? await getJukuMaxWaitlistRank(c.env.DB, cohort) : 0,
      cohort ? (await listJukuOrphanSubmissions(c.env.DB, cohort)).length : 0,
      unmatchedTotal,
    );

    // 「128 件中 12 件」の分母は期の全件 (表示トグルだけを反映)。ラウンドを含む
    // 9 フィルタはすべて分子側で効かせる
    const visible = includeDuplicateOld ? rows : summaryScope;
    const filters = readFilters(url, round);
    const filtered = sortRows(visible.filter((row) => matchesFilters(row, filters)), filters.sort);

    return c.json({
      success: true,
      data: {
        cohort,
        cohorts,
        round,
        applications: filtered.map((row) => row.view),
        total: visible.length,
        filtered: filtered.length,
        classes: classStats,
        summary,
        diagnosisSyncStatus: await readDiagnosisSyncStatus(c.env.DB, settings, cohort),
      },
    });
  } catch (err) {
    console.error('GET /api/juku/applications error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── GET /api/juku/classes — クラスマスタ + 充足数 (§4.4) ──────────────────────

juku.get('/api/juku/classes', async (c) => {
  try {
    const url = new URL(c.req.url);
    const { cohort } = await resolveCohort(c.env.DB, url.searchParams.get('cohort'));
    const classes = await listJukuClasses(c.env.DB, cohort);
    const rows = cohort
      ? (await listJukuApplications(c.env.DB, { cohort })).map((row) => toBoardRow(row))
      : [];
    const scope = rows.filter((row) => !isDuplicateOld(row));

    return c.json({
      success: true,
      data: { cohort, classes: buildClassStats(classes, scope) },
    });
  } catch (err) {
    console.error('GET /api/juku/classes error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── GET /api/juku/applications/:id — 詳細 (§4.1) ─────────────────────────────

juku.get('/api/juku/applications/:id', async (c) => {
  try {
    const id = c.req.param('id')!;
    const application = await getJukuApplicationWithAnswers(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }

    const [target] = await listJukuApplications(c.env.DB, { id });
    const view = target ? toBoardRow(target).view : null;

    // **GET は純読み取り** (P2)。以前ここでオンデマンド個別照会 (外部 HTTP + DB 書き込み)
    // を走らせていたが、requireRole の無い GET で副作用を起こすと Cookie 認証 GET の CSRF
    // (`<img src>`) で誘発できる。§11-5 の照会は画面が詳細を開いた直後に明示的な POST
    // /api/juku/diagnosis/sync (requireRole 済み) で 1 回叩く形に移した
    const [activityLog, notifications, diagnosis] = await Promise.all([
      listJukuActivityLog(c.env.DB, id),
      listJukuNotificationsForApplication(c.env.DB, id),
      listJukuDiagnosisForApplication(c.env.DB, id),
    ]);
    const flags = application.friend_id
      ? await listFriendSelectionFlags(c.env.DB, application.friend_id)
      : [];

    // 未突合の候補 (screens §2-3)。当人の LINE userId を持つ未突合の結果だけを
    // 出す。パネル内での直接紐づけは「候補 1 件 かつ この友だちの有効応募が
    // 1 件」のときに限る — 別児童の複数応募を推測で確定させない (spec §7.3.1)
    const lineUserId = target?.friend_line_user_id ?? null;
    const diagnosisCandidates = lineUserId
      ? await listJukuDiagnosisCandidatesForLineUser(c.env.DB, lineUserId)
      : [];
    const soleValidApplication = lineUserId
      ? await findJukuAutoLinkTarget(c.env.DB, lineUserId)
      : null;
    // 既に現在診断がある場合はパネルから直接紐づけさせない — §5-2 の差し替え
    // 2 段確認を迂回する経路になるため、紐づけ画面の警告フローへ送る
    const canLinkCandidateDirectly =
      diagnosisCandidates.length === 1 &&
      soleValidApplication?.applicationId === id &&
      !diagnosis.some((row) => row.superseded === 0);

    return c.json({
      success: true,
      data: {
        application: view,
        // 回答全文。パネルは長文 6 問と折りたたみ群をここから描く (screens §2-4)
        answers: parseAnswers(application.answers),
        activityLog: activityLog.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          detail: entry.detail,
          actorName: entry.actor_name,
          reason: entry.reason,
          createdAt: entry.created_at,
        })),
        notifications: notifications.map((n) => ({
          id: n.id,
          type: n.type,
          result: n.result,
          failureReason: n.failure_reason,
          altContactAt: n.alt_contact_at,
          createdAt: n.created_at,
        })),
        diagnosis: diagnosis.map(serializeDiagnosis),
        diagnosisCandidates: diagnosisCandidates.map(serializeDiagnosis),
        canLinkCandidateDirectly,
        selectionFlags: flags.map((flag) => ({
          kind: flag.kind,
          reason: flag.reason,
          actorName: flag.actor_name,
          createdAt: flag.created_at,
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/juku/applications/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── POST /api/juku/applications/bulk-transition (§4.1) ───────────────────────

juku.post('/api/juku/applications/bulk-transition', async (c) => {
  try {
    const body = await c.req.json<{
      action?: JukuTransitionAction;
      targets?: Array<{ id: string; expectedRev: string }>;
      rejectionReason?: 'slot' | 'mismatch' | 'other' | null;
    }>();

    const action = body.action;
    const targets = body.targets ?? [];
    if (!action) return c.json({ success: false, error: 'action は必須です' }, 400);
    // 一括で当選 (T3) は扱わない。配席が必須で、40 人分のクラスは一括では決めら
    // れない (screens §1-6)。確定・辞退も 1 件ずつの操作
    if (!BULK_ACTIONS.includes(action)) {
      return c.json(
        { success: false, error: 'この操作は一括では実行できません', code: 'invalid_transition' },
        400,
      );
    }
    if (targets.length === 0) {
      return c.json({ success: false, error: '対象が選択されていません' }, 400);
    }
    if (targets.some((t) => !t || typeof t.id !== 'string' || typeof t.expectedRev !== 'string')) {
      return c.json({ success: false, error: 'targets は id と expectedRev が必須です' }, 400);
    }
    if (body.rejectionReason != null && !isRejectionReason(body.rejectionReason)) {
      return c.json({ success: false, error: '落選理由の値が不正です' }, 400);
    }

    // ① 事前検証。全件拒否モデル (screens §1-6) — 1 件でも不許可なら実行しない
    const loaded: Array<{
      target: { id: string; expectedRev: string };
      application: JukuApplicationWithAnswers;
      to: JukuApplicationStatus;
    }> = [];
    const ineligible: Array<{ id: string; code: string; message: string }> = [];

    for (const target of targets) {
      const application = await getJukuApplicationWithAnswers(c.env.DB, target.id);
      if (!application) {
        ineligible.push({ id: target.id, code: 'not_found', message: '応募が見つかりません' });
        continue;
      }
      if (application.duplicate_kind) {
        ineligible.push({
          id: target.id,
          code: 'duplicate_locked',
          message: '重複扱いの応募は一括操作の対象外です',
        });
        continue;
      }
      if (!canTransition(application.status, action)) {
        ineligible.push({
          id: target.id,
          code: 'invalid_transition',
          message: 'この状態からは実行できない操作です',
        });
        continue;
      }
      const to = nextStatus(application.status, action);
      const guard = checkTransitionGuards(to, {
        rejectionReason: body.rejectionReason,
        waitlistOpt: waitlistOptOf(application),
      });
      if (guard) {
        ineligible.push({ id: target.id, code: guard.code, message: guard.message });
        continue;
      }
      loaded.push({ target, application, to });
    }

    if (ineligible.length > 0) {
      return c.json(
        {
          success: false,
          error: `${targets.length} 件中 ${ineligible.length} 件が対象外です`,
          code: 'ineligible_targets',
          data: { ineligible },
        },
        400,
      );
    }

    // ② 実行。楽観競合が出た時点で停止し、適用済み・未適用の内訳を返す
    const actor = actorOf(c);
    const push = pushContextOf(c);
    const applied: string[] = [];
    // 途中 409 停止時は適用済み分だけタグが付く (未適用分は状態も変わっていない)
    const warnings: string[] = [];
    for (let i = 0; i < loaded.length; i++) {
      const { target, application, to } = loaded[i];
      const tagEffect = await resolveTransitionTagEffect(c.env.DB, application, to);
      const result = await applyJukuTransition(c.env.DB, {
        id: target.id,
        expectedRev: target.expectedRev,
        toStatus: to,
        effects: effectsFor(application.status, to),
        cohort: application.cohort,
        currentWaitlistRank: application.waitlist_rank,
        classCode: null,
        rejectionReason: body.rejectionReason ?? null,
        reason: null,
        actorStaffId: actor.actorStaffId,
        actorName: actor.actorName,
        detail: JSON.stringify({ from: application.status, to, bulk: true }),
        tagEffect: tagEffect.effect,
      });
      if (!result.applied) {
        return c.json(
          {
            success: false,
            error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
            code: 'conflict',
            data: {
              applied,
              conflicted: target.id,
              remaining: loaded.slice(i + 1).map((l) => l.target.id),
            },
            warnings,
          },
          409,
        );
      }
      applied.push(target.id);
      // タグ解決の warning も CAS 成否確認後にまとめて足す — 先に積むと、この
      // 対象が競合 (409) で未適用に終わった回でも warnings に紛れ込んでしまう
      warnings.push(
        ...tagEffect.warnings,
        ...(await completeTransitionTag(
          c.env.DB,
          tagEffect.effect,
          result.tagPendingClaimed,
          push,
        )),
      );
    }

    return c.json({
      success: true,
      data: { applied, conflicted: null, remaining: [] },
      warnings,
    });
  } catch (err) {
    console.error('POST /api/juku/applications/bulk-transition error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── PATCH /api/juku/applications/:id — 配席・順位・メモ・落選理由 (§4.1) ──────

juku.patch('/api/juku/applications/:id', async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{
      expectedRev?: string;
      note?: string | null;
      classCode?: string | null;
      rejectionReason?: 'slot' | 'mismatch' | 'other' | null;
      waitlistRank?: number | null;
    }>();

    if (!body.expectedRev) {
      return c.json({ success: false, error: 'expectedRev は必須です' }, 400);
    }

    const application = await getJukuApplicationById(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    if (application.duplicate_kind) {
      return c.json(
        { success: false, error: '重複扱いの応募は編集できません', code: 'duplicate_locked' },
        400,
      );
    }

    const logs: JukuActivityLogInput[] = [];
    const patch: Parameters<typeof patchJukuApplication>[1] = {
      id,
      expectedRev: body.expectedRev,
      cohort: application.cohort,
      actor: actorOf(c),
      logs,
    };

    if (body.note !== undefined) {
      patch.note = body.note;
      logs.push({ kind: 'memo', detail: JSON.stringify({ note: body.note }) });
    }

    if (body.classCode !== undefined) {
      // 当選系の未配席化は拒否 (spec §7.4.2 — 配席を外すには先に状態を変える)
      if (!body.classCode && isSeated(application.status)) {
        return c.json(
          {
            success: false,
            error: '当選・繰り上げ当選・受講確定の応募は配席を外せません',
            code: 'seat_required',
          },
          400,
        );
      }
      if (body.classCode) {
        const classes = await listJukuClasses(c.env.DB, application.cohort);
        if (!classes.some((cls) => cls.code === body.classCode)) {
          return c.json({ success: false, error: 'この期に存在しないクラスです' }, 400);
        }
      }
      patch.classCode = body.classCode;
      logs.push({
        kind: 'seat',
        detail: JSON.stringify({ from: application.class_code, to: body.classCode }),
      });
    }

    if (body.rejectionReason !== undefined) {
      if (application.status !== 'rejected') {
        return c.json(
          { success: false, error: '落選理由は落選の応募にだけ設定できます' },
          400,
        );
      }
      if (!body.rejectionReason) {
        return c.json(
          { success: false, error: '落選理由は必須です', code: 'rejection_reason_required' },
          400,
        );
      }
      if (!isRejectionReason(body.rejectionReason)) {
        return c.json({ success: false, error: '落選理由の値が不正です' }, 400);
      }
      patch.rejectionReason = body.rejectionReason;
      logs.push({
        kind: 'status',
        detail: JSON.stringify({
          rejectionReason: { from: application.rejection_reason, to: body.rejectionReason },
        }),
      });
    }

    if (body.waitlistRank !== undefined && body.waitlistRank !== null) {
      if (!Number.isFinite(body.waitlistRank)) {
        return c.json({ success: false, error: '補欠順位は数値で指定してください' }, 400);
      }
      if (application.status !== 'waitlisted' || application.waitlist_rank === null) {
        return c.json({ success: false, error: '補欠順位は補欠の応募にだけ設定できます' }, 400);
      }
      const max = await getJukuMaxWaitlistRank(c.env.DB, application.cohort);
      const to = Math.min(Math.max(1, Math.trunc(body.waitlistRank)), max);
      patch.rankMove = { from: application.waitlist_rank, to };
      logs.push({
        kind: 'rank',
        detail: JSON.stringify({ from: application.waitlist_rank, to }),
      });
    }

    if (logs.length === 0) {
      return c.json({ success: false, error: '変更する項目がありません' }, 400);
    }

    const { applied } = await patchJukuApplication(c.env.DB, patch);
    const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }
    return c.json({ success: true, data: serializeApplicationState(latest) });
  } catch (err) {
    console.error('PATCH /api/juku/applications/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 紐づけ (§4.1 UC5 タブ 1) ────────────────────────────────────────────────

juku.get('/api/juku/friend-candidates', requireRole('owner', 'admin'), async (c) => {
  try {
    const url = new URL(c.req.url);
    const applicationId = url.searchParams.get('applicationId');
    const query = (url.searchParams.get('q') ?? '').trim();
    if (!applicationId) {
      return c.json({ success: false, error: 'applicationId は必須です' }, 400);
    }

    const application = await getJukuApplicationById(c.env.DB, applicationId);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    if (!query) return c.json({ success: true, data: { candidates: [] } });

    const candidates = await searchJukuFriendCandidates(c.env.DB, {
      lineAccountId: application.line_account_id,
      query,
    });
    return c.json({
      success: true,
      data: {
        candidates: candidates.map((friend) => ({
          id: friend.id,
          displayName: friend.display_name,
          pictureUrl: friend.picture_url,
          lineUserId: friend.line_user_id,
          isFollowing: Boolean(friend.is_following),
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/juku/friend-candidates error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.post('/api/juku/applications/:id/link-friend', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{ friendId?: string; expectedRev?: string }>();
    if (!body.friendId || !body.expectedRev) {
      return c.json({ success: false, error: 'friendId と expectedRev は必須です' }, 400);
    }

    const application = await getJukuApplicationById(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    // 付け替えは扱わない。紐づけ済みの応募を別の友だちに移すと、旧友だちの群と
    // 新友だちの群の 2 つを 1 リクエストで整合させることになり、途中で失敗すると
    // どちらも壊れる。解除 → 紐づけの 2 手に分ければ各手が単一の群だけを触る
    if (application.friend_id) {
      return c.json(
        {
          success: false,
          error:
            'この応募は既に友だちに紐づいています。付け替えるときは先に紐づけを解除してください',
          code: 'already_linked',
        },
        400,
      );
    }

    const friend = await c.env.DB.prepare(`SELECT * FROM friends WHERE id = ?`)
      .bind(body.friendId)
      .first<{ id: string; line_account_id: string | null; display_name: string | null }>();
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }
    // 候補検索の OA スコープと二重の防衛 (別 OA の friend への手動紐づけを拒否)
    if (friend.line_account_id !== application.line_account_id) {
      return c.json(
        { success: false, error: 'この応募とは別の LINE アカウントの友だちです' },
        400,
      );
    }

    const { applied } = await setJukuApplicationFriend(c.env.DB, {
      id,
      expectedRev: body.expectedRev,
      friendId: friend.id,
      actor: actorOf(c),
      log: {
        kind: 'link',
        detail: JSON.stringify({ friendId: friend.id, displayName: friend.display_name }),
      },
    });

    const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }

    // 重複判定は intake と同じ再構成関数を通す (規則を 2 か所に持たない)。
    // 失敗しても紐づけ自体は成功済みなので、積み残しを記録して警告で返す
    let reconcileFailed = false;
    try {
      await reconcileDuplicates(c.env.DB, latest);
    } catch (err) {
      reconcileFailed = true;
      await recordReconcileFailure(c.env.DB, id, err);
    }

    const reconciled = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    // 再判定が済んでいない応募には遡及付与しない (自己修復が計算分類で拾う)
    const funnelWarnings = reconcileFailed
      ? []
      : await recordLinkedApplicationFunnel(c, reconciled);

    // §11-8: 紐づけ済み結果の lineUserId が新しい現在値と食い違えば整合記録へ。
    // 自動で解除はしない (誤操作の訂正かアカウント変更かは人が判断する)
    const mismatchWarnings: string[] = [];
    try {
      const friendRow = await getFriendById(c.env.DB, friend.id);
      if (friendRow?.line_user_id) {
        const { flagged } = await flagJukuDiagnosisLineUserMismatch(
          c.env.DB,
          id,
          friendRow.line_user_id,
        );
        if (flagged > 0) {
          mismatchWarnings.push(
            `紐づけ済みの診断結果 ${flagged} 件が別の LINE アカウントの受診です。整合エラー一覧で確認してください`,
          );
        }
      }
    } catch (err) {
      console.error('juku link-friend diagnosis mismatch check error:', err);
    }

    return c.json({
      success: true,
      data: serializeApplicationState(reconciled),
      warnings: [
        ...(reconcileFailed ? [RECONCILE_WARNING] : []),
        ...funnelWarnings,
        ...mismatchWarnings,
      ],
    });
  } catch (err) {
    console.error('POST /api/juku/applications/:id/link-friend error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.post('/api/juku/applications/:id/unlink-friend', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const body = await c.req.json<{ expectedRev?: string }>();
    if (!body.expectedRev) {
      return c.json({ success: false, error: 'expectedRev は必須です' }, 400);
    }

    const application = await getJukuApplicationById(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    // 解除後は自応募がどの群にも属さないので、再構成の対象は解除前の友だちの群
    const previousFriendId = application.friend_id;

    // §11-8 の lineUserId 不一致検査はここには置かない: 解除後の応募には現在の
    // line_user_id が無く、比較対象が消えるので検査が空振りになる。付け替えは
    // link-friend が already_linked で弾いて「解除 → 紐づけ」の 2 手を強制する
    // ため、訂正は必ず link-friend 側の検査を通って完了する

    const { applied } = await setJukuApplicationFriend(c.env.DB, {
      id,
      expectedRev: body.expectedRev,
      friendId: null,
      actor: actorOf(c),
      log: { kind: 'link', detail: JSON.stringify({ unlinkedFrom: previousFriendId }) },
    });

    const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }

    // 再構成に失敗すると、解除前の友だちの群に古い重複マークが残り続ける。
    // 応答を 500 にして解除自体を無かったことにはできない (解除は成功済み) ので、
    // 未完の再構成を integrity_error に記録し、受付処理の再実行から拾えるようにする
    let reconcileFailed = false;
    if (previousFriendId) {
      try {
        await reconcileDuplicates(c.env.DB, { ...latest, friend_id: previousFriendId });
      } catch (err) {
        reconcileFailed = true;
        await recordReconcileFailure(c.env.DB, id, err, previousFriendId);
      }
    }

    const reconciled = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    // 旧 friend の applied milestone を再導出する。再紐づけなしの解除で根拠を
    // 失えば削除され、他の応募が残っていれば最早値へ縮む。
    //
    // 再構成が失敗したときは**走らせない**: 古い重複マークのまま再計算すると、
    // 誤った応募の提出日時を書いてしまう。その値は「現在紐づく応募の提出日時集合」
    // に含まれるため自己修復の帰属チェックでも直らない。触らずに残せば、解除済み
    // 応募由来の reached_at は集合に無いので次の tick が正しく再導出する
    const milestoneWarnings =
      previousFriendId && !reconcileFailed
        ? await rederiveAppliedMilestone(
            c.env.DB,
            reconciled.line_account_id,
            reconciled.cohort,
            previousFriendId,
          )
        : [];

    return c.json({
      success: true,
      data: serializeApplicationState(reconciled),
      warnings: [...(reconcileFailed ? [RECONCILE_WARNING] : []), ...milestoneWarnings],
    });
  } catch (err) {
    console.error('POST /api/juku/applications/:id/unlink-friend error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.post(
  '/api/juku/applications/:id/clear-duplicate',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      const body = await c.req.json<{ expectedRev?: string; reason?: string | null }>();
      if (!body.expectedRev) {
        return c.json({ success: false, error: 'expectedRev は必須です' }, 400);
      }

      const application = await getJukuApplicationById(c.env.DB, id);
      if (!application) {
        return c.json({ success: false, error: 'Application not found' }, 404);
      }
      // 重複扱いでない応募に duplicate_cleared を立てると、以後その応募は
      // 再構成の対象から永久に外れる (getJukuApplicationsForFriendInRound の
      // WHERE)。解除できるのは実際にマークが付いている行だけ
      if (!application.duplicate_kind) {
        return c.json(
          { success: false, error: 'この応募は重複扱いではありません', code: 'not_duplicate' },
          400,
        );
      }

      const { applied } = await clearJukuDuplicate(c.env.DB, {
        id,
        expectedRev: body.expectedRev,
        actor: actorOf(c),
        reason: body.reason ?? null,
      });

      const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
      if (!applied) {
        return c.json(
          {
            success: false,
            error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
            code: 'conflict',
            data: serializeApplicationState(latest),
          },
          409,
        );
      }

      // 残りの群から解除済みの応募が抜けるので、正本を選び直す
      let reconcileFailed = false;
      if (latest.friend_id) {
        try {
          await reconcileDuplicates(c.env.DB, latest);
        } catch (err) {
          reconcileFailed = true;
          await recordReconcileFailure(c.env.DB, id, err);
        }
      }

      const reconciled = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
      return c.json({
        success: true,
        data: serializeApplicationState(reconciled),
        warnings: reconcileFailed ? [RECONCILE_WARNING] : [],
      });
    } catch (err) {
      console.error('POST /api/juku/applications/:id/clear-duplicate error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

// ─── 選考フラグ (§4.1。friend 単位・staff 可) ──────────────────────────────────

/** フラグは friend に付くが、履歴は応募のタイムラインに出る (screens §2-2) */
async function logFlagOnApplications(
  db: D1Database,
  input: { friendId: string; log: JukuActivityLogInput; actor: JukuActorInput },
): Promise<void> {
  const result = await db
    .prepare(`SELECT id FROM juku_applications WHERE friend_id = ?`)
    .bind(input.friendId)
    .all<{ id: string }>();
  for (const row of result.results) {
    await db
      .prepare(
        `INSERT INTO juku_activity_log
           (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))`,
      )
      .bind(
        crypto.randomUUID(),
        row.id,
        input.log.kind,
        input.log.detail ?? null,
        input.actor.actorStaffId,
        input.actor.actorName,
        input.log.reason ?? null,
      )
      .run();
  }
}

juku.post('/api/juku/flags', async (c) => {
  try {
    const body = await c.req.json<{
      friendId?: string;
      kind?: 'caution' | 'priority';
      reason?: string | null;
    }>();
    if (!body.friendId || !isFlagKind(body.kind)) {
      return c.json({ success: false, error: 'friendId と kind は必須です' }, 400);
    }
    // 理由の無い赤旗は次の期に読み返せない (§4.1「理由つき」)
    const reason = body.reason?.trim();
    if (!reason) {
      return c.json(
        { success: false, error: '選考フラグには理由の記入が必要です', code: 'reason_required' },
        400,
      );
    }
    const friendExists = await c.env.DB.prepare(`SELECT 1 AS ok FROM friends WHERE id = ?`)
      .bind(body.friendId)
      .first<{ ok: number }>();
    if (!friendExists) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    const actor = actorOf(c);
    const flag = await addFriendSelectionFlag(c.env.DB, {
      friendId: body.friendId,
      kind: body.kind,
      reason,
      actorStaffId: actor.actorStaffId,
      actorName: actor.actorName,
    });
    await logFlagOnApplications(c.env.DB, {
      friendId: body.friendId,
      actor,
      log: {
        kind: 'flag',
        detail: JSON.stringify({ kind: body.kind, action: 'add' }),
        reason,
      },
    });

    return c.json({
      success: true,
      data: { kind: flag.kind, reason: flag.reason, createdAt: flag.created_at },
    });
  } catch (err) {
    console.error('POST /api/juku/flags error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.delete('/api/juku/flags', async (c) => {
  try {
    const body = await c.req.json<{ friendId?: string; kind?: 'caution' | 'priority' }>();
    if (!body.friendId || !isFlagKind(body.kind)) {
      return c.json({ success: false, error: 'friendId と kind は必須です' }, 400);
    }

    const actor = actorOf(c);
    const removed = await removeFriendSelectionFlag(c.env.DB, {
      friendId: body.friendId,
      kind: body.kind,
    });
    if (removed) {
      await logFlagOnApplications(c.env.DB, {
        friendId: body.friendId,
        actor,
        log: { kind: 'flag', detail: JSON.stringify({ kind: body.kind, action: 'remove' }) },
      });
    }
    return c.json({ success: true, data: { removed } });
  } catch (err) {
    console.error('DELETE /api/juku/flags error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 整合エラー (§4.4) ───────────────────────────────────────────────────────

/** C6a の結果不明とみなす claim 経過時間 (§2-3 の 10 分)。自動遷移はしない */
const RESULT_URL_STALE_MINUTES = 10;

/**
 * §12-2 の `payments` 4 サブセクション。
 *
 * ①未処理イベントは **`legacy_applied` で再処理可否を分ける**: 0 = マーカー設定前に
 * 失敗し続けた行で作用未実行が確定しているため再処理は安全 / 1 = マーカー後の失敗で
 * 作用の実行有無が不明なため**拒否**する (リセットすると「作用スキップのまま done」
 * という成功の痕跡だけが残る)。判定は db 層の CAS が持ち、ここは画面がボタンを
 * 落とせるようにフラグを返すだけ。
 */
async function buildPaymentsIntegrity(db: D1Database) {
  const [events, integrity, stalls, notifications] = await Promise.all([
    listUnprocessedStripeEvents(db),
    listPaymentIntegrityErrors(db),
    listStalledPayments(db, { now: jstNow() }),
    listUnresolvedPaymentNotifications(db),
  ]);

  return {
    events: events.map((row) => ({
      id: row.id,
      stripeEventId: row.stripe_event_id,
      type: row.event_type,
      paymentId: row.payment_id,
      attempts: row.attempts,
      lastError: row.last_error,
      processedAt: row.processed_at,
      legacyApplied: row.legacy_applied === 1,
      // 作用の実行有無が不明な行は再処理させない (欠落は Stripe ダッシュボードで手当て)
      reprocessable: row.legacy_applied === 0,
    })),
    integrity: integrity.map((row) => ({
      id: row.id,
      purpose: row.purpose,
      targetId: row.target_id,
      status: row.status,
      amount: row.amount,
      dueAt: row.due_at,
      paidAt: row.paid_at,
      // 解消 CAS の条件。解析済み JSON から組み直すとキー順・空白差で 409 になる
      rawError: row.integrity_error,
      updatedAt: row.updated_at,
    })),
    stalls: stalls.map((row) => ({
      id: row.id,
      purpose: row.purpose,
      targetId: row.target_id,
      status: row.status,
      dueAt: row.due_at,
      effectsStatus: row.effects_status,
      effectsAttempts: row.effects_attempts,
      effectsError: row.effects_error,
      applicationStatus: row.application_status,
      reasons: {
        expiry: row.stalled_expiry === 1,
        effectsRunning: row.stalled_effects_running === 1,
        effectsFailed: row.stalled_effects_failed === 1,
        held: row.stalled_held === 1,
        autoWithdraw: row.stalled_auto_withdraw === 1,
        orphanTarget: row.orphan_target === 1,
        // 決済行 friend と応募 friend の食い違い。同じ乖離が完了通知の結果 URL
        // 同梱でも誤送の元になる (payment-effects の三者一致ゲート)
        friendMismatch: row.friend_mismatch === 1,
      },
    })),
    notifications: notifications.map((row) => ({
      id: row.id,
      paymentId: row.payment_id,
      purpose: row.purpose,
      targetId: row.target_id,
      kind: row.kind,
      result: row.result,
      failureReason: row.failure_reason,
      updatedAt: row.updated_at,
    })),
  };
}

/** §12-2 の `diagnosis` キー (整合エラー + 取り込みエラー台帳 + C6a の要対応) */
async function buildDiagnosisIntegrity(db: D1Database) {
  const [results, intakeErrors, sendIssues] = await Promise.all([
    listJukuDiagnosisIntegrityErrors(db),
    listJukuDiagnosisIntakeErrors(db),
    listJukuDiagnosisSendIssues(db, {
      staleBefore: jstOffsetFrom(jstNow(), -RESULT_URL_STALE_MINUTES),
    }),
  ]);

  return {
    results: results.map((row) => ({
      id: row.id,
      externalId: row.external_id,
      lineUserId: row.line_user_id,
      applicationId: row.application_id,
      envelopeApplicationId: row.envelope_application_id,
      takenAt: row.taken_at,
      receivedAt: row.received_at,
      rawError: row.integrity_error,
    })),
    intakeErrors: intakeErrors.map((row) => ({
      id: row.id,
      receivedAt: row.received_at,
      reason: row.reason,
      envelopeSummary: row.envelope_summary,
    })),
    sendIssues: sendIssues.map((row) => ({
      id: row.id,
      externalId: row.external_id,
      applicationId: row.application_id,
      state: row.result_url_send_state,
      attempts: row.result_url_send_attempts,
      claimedAt: row.result_url_claimed_at,
      // 'unknown' は人が sent / failed を確定する (push は取消不能なので自動遷移なし)
      kind: row.issue_kind,
    })),
  };
}

juku.get('/api/juku/integrity', async (c) => {
  try {
    const url = new URL(c.req.url);
    const { cohort } = await resolveCohort(c.env.DB, url.searchParams.get('cohort'));
    // 説明会セクションは resolveCohort に依存させない (§10) — 説明会の同期設定しか
    // 無い期でも integrity が見えること。cohort フィルタも掛けない: 期未割り当て・
    // 期移動の行こそ人が見る必要がある
    const seminar = await listSeminarIntegrityRows(c.env.DB);
    // payments / diagnosis も cohort で絞らない (§12-2)。target 応募が消えた孤児・
    // 期未割り当ての行こそ人が見る必要があり、cohort で絞ると検知経路が消える
    const [payments, diagnosis] = await Promise.all([
      buildPaymentsIntegrity(c.env.DB),
      buildDiagnosisIntegrity(c.env.DB),
    ]);
    if (!cohort) {
      return c.json({
        success: true,
        data: { cohort: '', applications: [], orphans: [], seminar, payments, diagnosis },
      });
    }

    // サマリーバーのバッジと同じ述語・同じ母集団で数える。SQL 側に規則を二重に
    // 持たせると、バッジの件数と一覧の行数が食い違う
    const cutoff = pendingConfirmationCutoff();
    const [allRows, orphans] = await Promise.all([
      listJukuApplications(c.env.DB, { cohort }),
      listJukuOrphanSubmissions(c.env.DB, cohort),
    ]);
    const applications = allRows
      .filter((row) => row.duplicate_kind !== 'old')
      .filter((row) => isIntegrityFlagged(row, cutoff));

    return c.json({
      success: true,
      data: {
        cohort,
        applications: applications.map((row) => {
          const { view } = toBoardRow(row);
          return {
            id: view.id,
            applicantName: view.applicantName,
            formSubmissionId: row.form_submission_id,
            status: view.status,
            integrityError: view.integrityError,
            confirmationStatus: view.confirmationStatus,
            rev: view.rev,
            createdAt: view.createdAt,
          };
        }),
        orphans: orphans.map((row) => ({
          formSubmissionId: row.id,
          formId: row.form_id,
          cohort: row.cohort,
          round: row.round,
          applicantName: answerText(parseAnswers(row.data), 'applicant_name'),
          createdAt: row.created_at,
        })),
        seminar,
        payments,
        diagnosis,
      },
    });
  } catch (err) {
    console.error('GET /api/juku/integrity error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 説明会 integrity (§10) ──────────────────────────────────────────────────

interface SeminarIntegrityRow {
  id: string;
  line_account_id: string;
  external_id: string;
  line_user_id: string;
  friend_id: string | null;
  cohort: string | null;
  session_id: string;
  session_date: string;
  integrity_error: string;
  synced_at: string;
}

/**
 * `integrity_error` を持つ説明会ミラー行。OA で絞らない — 同期設定を移した後に
 * 取り残された行が見えなくなるのを防ぐ (件数はダッシュボード health と同じ述語)。
 *
 * `rawError` は**保存済みの生文字列をそのまま**返す: 解消 API の CAS
 * (`integrity_error = ?`) に使うので、解析済み events から組み直すと
 * キー順・空白の差で必ず 409 になる。
 */
async function listSeminarIntegrityRows(db: D1Database): Promise<
  Array<{
    id: string;
    lineAccountId: string;
    externalId: string;
    lineUserId: string;
    friendId: string | null;
    cohort: string | null;
    sessionId: string;
    sessionDate: string;
    events: JukuSeminarIntegrityEvent[];
    rawError: string;
    syncedAt: string;
  }>
> {
  const rows = await db
    .prepare(
      `SELECT id, line_account_id, external_id, line_user_id, friend_id, cohort,
              session_id, session_date, integrity_error, synced_at
         FROM juku_seminar_registrations
        WHERE integrity_error IS NOT NULL
        ORDER BY synced_at DESC, id ASC`,
    )
    .all<SeminarIntegrityRow>();

  return rows.results.map((row) => ({
    id: row.id,
    lineAccountId: row.line_account_id,
    externalId: row.external_id,
    lineUserId: row.line_user_id,
    friendId: row.friend_id,
    cohort: row.cohort,
    sessionId: row.session_id,
    sessionDate: row.session_date,
    events: parseSeminarIntegrityEvents(row.integrity_error),
    rawError: row.integrity_error,
    syncedAt: row.synced_at,
  }));
}

/**
 * 「確認済み」マーク (§10 / 判断 #11)。監査ログは持たず、タグにも触らない —
 * 人が判断して手で直す前提のマークで、同期が新しい事象を検知すれば再記録される。
 */
// ─── 決済 / 診断の整合操作 (§12-2) ───────────────────────────────────────────
//
// 解消はすべて **生文字列の CAS**（seminar の rawError と同じ規則）。表示後に
// 新しい不整合が追記された行を、古い認識のまま消させない。CAS 不成立は 409 +
// 最新値を返して画面に再確認させる。

/** 整合エラー解消の共通形。expectedError は一覧の rawError をそのまま受ける */
async function resolveRawErrorCas(
  c: Context<Env>,
  clear: (expectedError: string) => Promise<boolean>,
  latest: () => Promise<string | null>,
): Promise<Response> {
  const parsed = await readJsonBody<{ expectedError?: string }>(c);
  if (!parsed.ok) {
    return c.json({ success: false, error: 'リクエスト形式が不正です' }, 400);
  }
  const expectedError = parsed.body.expectedError;
  if (typeof expectedError !== 'string' || expectedError === '') {
    return c.json(
      { success: false, error: 'expectedError には一覧の rawError をそのまま指定してください' },
      400,
    );
  }
  if (await clear(expectedError)) {
    return c.json({ success: true, data: { resolved: true } });
  }
  return c.json(
    {
      success: false,
      error: '表示後に新しい不整合が記録されました。内容を確認してから解消してください',
      data: { rawError: await latest() },
    },
    409,
  );
}

juku.post('/api/juku/integrity/payments/:id/resolve', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    return await resolveRawErrorCas(
      c,
      (expectedError) => clearPaymentIntegrityError(c.env.DB, id, expectedError),
      async () => (await getPaymentById(c.env.DB, id))?.integrity_error ?? null,
    );
  } catch (err) {
    console.error('POST /api/juku/integrity/payments/:id/resolve error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// 未処理イベントの再処理。**legacy_applied=1 は db 層の CAS が弾く** — 作用の
// 実行有無が不明な行をリセットすると「作用スキップのまま done」が残る
juku.post('/api/juku/integrity/payments/events/:id/reprocess', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    if (await resetStripeEventForReprocess(c.env.DB, id)) {
      return c.json({ success: true, data: { id } });
    }
    return c.json(
      {
        success: false,
        error:
          '再処理できません。作用の実行有無が不明なイベント (legacy) か、既に再処理済みです。欠落の可能性は Stripe ダッシュボードで手当てしてください',
        code: 'not_reprocessable',
      },
      409,
    );
  } catch (err) {
    console.error('POST /api/juku/integrity/payments/events/:id/reprocess error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// 滞留の解除操作。「再試行」(failed の attempts リセット) と「effects 実行」
// (held → pending = 裁定後の起動) は**別の操作**。混ぜると裁定待ちを自動再開させる
juku.post('/api/juku/integrity/payments/:id/effects', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const parsed = await readJsonBody<{ from?: 'failed' | 'held' }>(c);
    if (!parsed.ok || (parsed.body.from !== 'failed' && parsed.body.from !== 'held')) {
      return c.json({ success: false, error: 'from には failed か held を指定してください' }, 400);
    }
    if (await resetPaymentEffects(c.env.DB, id, parsed.body.from)) {
      return c.json({ success: true, data: { id } });
    }
    return c.json(
      { success: false, error: '対象の状態が変わっています。一覧を再読み込みしてください', code: 'conflict' },
      409,
    );
  } catch (err) {
    console.error('POST /api/juku/integrity/payments/:id/effects error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// 通知の結果不明を人が確定する。**自動確定はしない** (LINE push は取消不能)
juku.post(
  '/api/juku/integrity/payments/notifications/:id/confirm',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      const parsed = await readJsonBody<{ result?: 'success' | 'failed'; reason?: string }>(c);
      if (!parsed.ok || (parsed.body.result !== 'success' && parsed.body.result !== 'failed')) {
        return c.json({ success: false, error: 'result には success か failed を指定してください' }, 400);
      }
      const applied = await confirmPaymentNotificationResult(c.env.DB, {
        notificationId: id,
        result: parsed.body.result,
        failureReason: parsed.body.reason ?? null,
      });
      if (applied) return c.json({ success: true, data: { id } });
      return c.json(
        { success: false, error: '既に確定済みです。一覧を再読み込みしてください', code: 'conflict' },
        409,
      );
    } catch (err) {
      console.error('POST /api/juku/integrity/payments/notifications/:id/confirm error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

juku.post('/api/juku/integrity/diagnosis/:id/resolve', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    return await resolveRawErrorCas(
      c,
      (expectedError) => clearJukuDiagnosisIntegrityError(c.env.DB, id, expectedError),
      async () => (await getJukuDiagnosisById(c.env.DB, id))?.integrity_error ?? null,
    );
  } catch (err) {
    console.error('POST /api/juku/integrity/diagnosis/:id/resolve error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.post(
  '/api/juku/integrity/diagnosis/intake-errors/:id/resolve',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      if (await resolveJukuDiagnosisIntakeError(c.env.DB, id)) {
        return c.json({ success: true, data: { id } });
      }
      return c.json({ success: false, error: '既に解消済みです', code: 'conflict' }, 409);
    } catch (err) {
      console.error('POST /api/juku/integrity/diagnosis/intake-errors/:id/resolve error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

// C6a の要対応。'sending' の結果不明は人が sent / failed を確定し、attempts 上限
// 到達は再試行リセットで runner に戻す
juku.post(
  '/api/juku/integrity/diagnosis/:id/result-url',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      const parsed = await readJsonBody<{ action?: 'confirm' | 'retry'; result?: 'sent' | 'failed' }>(c);
      if (!parsed.ok) {
        return c.json({ success: false, error: 'リクエスト形式が不正です' }, 400);
      }
      if (parsed.body.action === 'retry') {
        if (await resetJukuDiagnosisResultUrlSend(c.env.DB, id)) {
          return c.json({ success: true, data: { id } });
        }
        return c.json({ success: false, error: '対象の状態が変わっています', code: 'conflict' }, 409);
      }
      if (
        parsed.body.action === 'confirm' &&
        (parsed.body.result === 'sent' || parsed.body.result === 'failed')
      ) {
        if (await confirmJukuDiagnosisResultUrlSend(c.env.DB, id, parsed.body.result)) {
          return c.json({ success: true, data: { id } });
        }
        return c.json({ success: false, error: '対象の状態が変わっています', code: 'conflict' }, 409);
      }
      return c.json(
        { success: false, error: 'action には confirm (result 必須) か retry を指定してください' },
        400,
      );
    } catch (err) {
      console.error('POST /api/juku/integrity/diagnosis/:id/result-url error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

juku.post(
  '/api/juku/integrity/seminar/:id/resolve',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      const body = await c.req.json<{ expectedError?: string }>();
      const expectedError = body.expectedError;
      if (typeof expectedError !== 'string' || expectedError === '') {
        return c.json(
          { success: false, error: 'expectedError には一覧の rawError をそのまま指定してください' },
          400,
        );
      }

      const row = await getJukuSeminarRegistrationById(c.env.DB, id);
      if (!row) {
        return c.json({ success: false, error: 'Registration not found' }, 404);
      }

      // 帰属訂正 3 事象を含む行だけ、§4 手順 8 と同じ target 生成規則で再導出する
      // (クラッシュで再導出前のまま人が解消した場合の取り残し防止。冪等なので
      //  通常は no-op)。attended_regression だけの行では再導出しない —
      // 状態変化に再導出をかけると維持すべき参加 milestone を消してしまう
      const targets = seminarRederiveTargets(row);
      if (targets.length > 0) {
        try {
          await rederiveJukuMilestones(c.env.DB, row.line_account_id, targets);
        } catch (err) {
          // 再導出前に integrity_error を消すと、移送元を直す契機が永久に失われる。
          // マークは残したまま失敗させ、人にもう一度実行させる
          console.error('POST /api/juku/integrity/seminar/:id/resolve rederive error:', err);
          return c.json(
            {
              success: false,
              error:
                '日次推移の再導出に失敗したため解消しませんでした。時間をおいて再実行してください',
            },
            500,
          );
        }
      }

      const { applied } = await clearJukuSeminarIntegrityError(c.env.DB, id, expectedError);
      if (!applied) {
        // 表示後に同期が追記した未確認イベントを消さないための CAS。最新を返して
        // 画面に再確認させる
        const latest = await getJukuSeminarRegistrationById(c.env.DB, id);
        return c.json(
          {
            success: false,
            error: '表示後に新しい不整合が記録されました。内容を確認してから解消してください',
            data: {
              rawError: latest?.integrity_error ?? null,
              events: parseSeminarIntegrityEvents(latest?.integrity_error ?? null),
            },
          },
          409,
        );
      }

      return c.json({ success: true, data: { id } });
    } catch (err) {
      console.error('POST /api/juku/integrity/seminar/:id/resolve error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

// ─── 説明会同期設定 (§2.3) ───────────────────────────────────────────────────

/**
 * 期設定と取り込み先 OA の保存。
 *
 * 「1 取り込み元 = 1 OA」は**書き込み自体で原子化する** — SELECT で他 OA の有無を
 * 見てから保存する 2 手だと、並行 PUT が両方成功し得る。同一 OA の更新は
 * ガードに掛からない (`line_account_id != ?`)。
 *
 * `cohorts: []` は許容する (同期は続くが全行 cohort=NULL になり警告帯で可視化 —
 * 実質の無効化)。
 */
juku.put('/api/juku/seminar-sync-config', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{
      lineAccountId?: string;
      cohorts?: Array<{ cohort?: string; from?: string; to?: string }>;
    }>();

    const lineAccountId = body.lineAccountId?.trim();
    if (!lineAccountId) {
      return c.json({ success: false, error: 'lineAccountId は必須です' }, 400);
    }
    if (!Array.isArray(body.cohorts)) {
      return c.json({ success: false, error: 'cohorts は配列で指定してください' }, 400);
    }

    const windows: JukuSeminarCohortWindow[] = [];
    for (const entry of body.cohorts) {
      const cohort = entry?.cohort?.trim();
      if (!cohort) {
        return c.json({ success: false, error: '期のコード (cohort) は必須です' }, 400);
      }
      // JST オフセット付き ISO のみ。naive 文字列を許すと帰属の境界判定が
      // 実行環境のタイムゾーンで割れる
      const from = normalizeJstTimestamp(entry?.from);
      const to = normalizeJstTimestamp(entry?.to);
      if (!from || !to) {
        return c.json(
          {
            success: false,
            error: `期 ${cohort} の from / to は JST のオフセット付き ISO 8601 (例 2026-08-01T00:00:00.000+09:00) で指定してください`,
          },
          400,
        );
      }
      if (Date.parse(from) >= Date.parse(to)) {
        return c.json(
          { success: false, error: `期 ${cohort} の from は to より前でなければなりません` },
          400,
        );
      }
      windows.push({ cohort, from, to });
    }

    for (let i = 0; i < windows.length; i++) {
      for (let j = i + 1; j < windows.length; j++) {
        const a = windows[i];
        const b = windows[j];
        if (a.cohort === b.cohort) {
          return c.json({ success: false, error: `期 ${a.cohort} が重複しています` }, 400);
        }
        // 半開区間 [from, to) の重複。重複を許すと帰属が一意に決まらない
        if (Date.parse(a.from) < Date.parse(b.to) && Date.parse(b.from) < Date.parse(a.to)) {
          return c.json(
            {
              success: false,
              error: `期 ${a.cohort} と ${b.cohort} の期間が重複しています`,
            },
            400,
          );
        }
      }
    }

    const account = await getLineAccountById(c.env.DB, lineAccountId);
    if (!account) {
      return c.json({ success: false, error: 'LINE account not found' }, 404);
    }

    const value = JSON.stringify({ cohorts: windows } satisfies JukuSeminarSyncConfig);
    const { applied } = await saveJukuSeminarSyncConfig(c.env.DB, {
      lineAccountId,
      value,
      now: toJstString(new Date()),
    });

    if (!applied) {
      return c.json(
        {
          success: false,
          error:
            '別の LINE 公式アカウントに説明会同期の設定があります (1 つの取り込み元は 1 アカウントに対応します)',
        },
        409,
      );
    }

    return c.json({ success: true, data: { lineAccountId, cohorts: windows } });
  } catch (err) {
    console.error('PUT /api/juku/seminar-sync-config error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 集客ダッシュボード (§7) ─────────────────────────────────────────────────

/** 日次の表示範囲。JST 日付の半開区間 [from, to) */
export interface JukuDashboardDailyWindow {
  from: string;
  to: string;
}

/** 期設定も milestone も無い期の既定の軸 (判断 #16 — ゼロ状態でも日付軸が要る) */
const DASHBOARD_FALLBACK_DAYS = 28;

/** 軸の上限。取り込み元の異常な日付で数百本の目盛りを描かないための安全弁 */
const DASHBOARD_MAX_DAYS = 400;

const DAY_MS = 24 * 60 * 60 * 1000;

function addJstDays(day: string, days: number): string {
  return toJstString(new Date(Date.parse(`${day}T00:00:00.000+09:00`) + days * DAY_MS)).slice(0, 10);
}

function daySpan(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000+09:00`) - Date.parse(`${from}T00:00:00.000+09:00`)) / DAY_MS,
  );
}

/**
 * 日次の表示範囲 (§7)。
 *
 * 下限 = min(期 from, 最小 reached_on) / 上限 = min(今日 + 1, max(期 to, 最大 reached_on + 1 日))。
 * 申込日は期 from (セッション基準) より前に遡り、参加・応募は期 to 以後にも起き得るので
 * **両端とも自動拡張する** — 固定 [from, to) で切ると正当な件数と total が欠落する。
 * 期設定が無い期 (応募側のみ) は [最小 reached_on, 今日 + 1) にフォールバックし、
 * どちらも無ければ直近 28 日 (判断 #16)。
 */
export function jukuDashboardDailyWindow(input: {
  cohortFrom: string | null;
  cohortTo: string | null;
  minReachedOn: string | null;
  maxReachedOn: string | null;
  today: string;
}): JukuDashboardDailyWindow {
  const tomorrow = addJstDays(input.today, 1);
  const fallback = {
    from: addJstDays(input.today, -(DASHBOARD_FALLBACK_DAYS - 1)),
    to: tomorrow,
  };
  const clampSpan = (window: JukuDashboardDailyWindow): JukuDashboardDailyWindow =>
    // 異常に古い reached_on が来ても目盛りが暴発しないよう直近側を残して切る
    daySpan(window.from, window.to) > DASHBOARD_MAX_DAYS
      ? { from: addJstDays(window.to, -DASHBOARD_MAX_DAYS), to: window.to }
      : window;

  // 期の from / to は JST オフセット付き ISO (normalizeJstTimestamp 済み) なので
  // 先頭 10 文字がそのまま JST 日付になる
  const cohortFrom = input.cohortFrom?.slice(0, 10) ?? null;
  const cohortTo = input.cohortTo?.slice(0, 10) ?? null;

  // 期設定が無い期 (応募側のみ) は [最小 reached_on, 今日 + 1)。上限を
  // 「最大 reached_on + 1 日」で閉じない — 期の終わりが分からない期では、
  // 軸が最後の到達日で止まって以後の推移 (0 の連続) が見えなくなる
  if (!cohortFrom || !cohortTo) {
    // 未来日の reached_on (取り込み元の異常値) では from > to になって軸が空になる。
    // 期設定ありの分岐と同じく判断 #16 の既定に倒す
    if (!input.minReachedOn || input.minReachedOn >= tomorrow) return fallback;
    return clampSpan({ from: input.minReachedOn, to: tomorrow });
  }

  const from = [cohortFrom, input.minReachedOn ?? cohortFrom].reduce((a, b) => (a <= b ? a : b));
  const upper = [cohortTo, input.maxReachedOn ? addJstDays(input.maxReachedOn, 1) : cohortTo].reduce(
    (a, b) => (a >= b ? a : b),
  );
  const to = [upper, tomorrow].reduce((a, b) => (a <= b ? a : b));

  // 開始前の期 (from が未来) など範囲が反転する組み合わせでは軸が消える。
  // 判断 #16 と同じ既定に倒して、参考系列だけでも描けるようにする
  if (to <= from) return fallback;
  return clampSpan({ from, to });
}

/** 半開区間の全日付。ゼロ件日を 0 で埋めるために日付を欠かさない */
export function enumerateJstDays(window: JukuDashboardDailyWindow): string[] {
  const days: string[] = [];
  for (let day = window.from; day < window.to; day = addJstDays(day, 1)) days.push(day);
  return days;
}

export interface JukuDashboardScope {
  cohort: string;
  cohorts: string[];
  /** 指定された期が和集合に無い (呼び出し側が 400 にする) */
  requestedUnknown: boolean;
  settings: JukuFormSettingsRow[];
  /** 同期設定を持つ OA。未設定・破損・複数設定では null */
  syncAccountId: string | null;
  syncCohorts: JukuSeminarCohortWindow[];
  configured: boolean;
  configBroken: boolean;
}

/**
 * 期の一覧は応募側 (`juku_form_settings`) と説明会側 (同期設定) の**和集合** (判断 #14)。
 * `resolveCohort` は変更しない — 共通化すると既存の選考画面の既定 cohort が
 * 「説明会側にしか無い期」へ変わり得る (既存挙動の回帰境界)。
 */
export async function resolveDashboardCohorts(
  db: D1Database,
  requested: string | null,
): Promise<JukuDashboardScope> {
  const [settings, configRows] = await Promise.all([
    getJukuFormSettingsList(db),
    listJukuSeminarSyncConfigRows(db),
  ]);

  // 「1 取り込み元 = 1 OA」が契約なので、複数 OA に設定があるのは設定異常。
  // どれも正としない = parse 失敗と同じ configBroken として画面に出す
  // (同期側も同じ状態を失敗として扱う)
  const single = configRows.length === 1 ? configRows[0] : null;
  const config = single ? parseJukuSeminarSyncConfig(single.value) : null;
  const configured = configRows.length > 0;

  const cohorts = [
    ...new Set([
      ...settings.map((row) => row.cohort),
      ...(config?.cohorts ?? []).map((window) => window.cohort),
    ]),
  ].sort((a, b) => b.localeCompare(a));

  const trimmed = requested?.trim() ?? '';
  const requestedUnknown = trimmed !== '' && !cohorts.includes(trimmed);

  return {
    cohort: trimmed !== '' && !requestedUnknown ? trimmed : (cohorts[0] ?? ''),
    cohorts,
    requestedUnknown,
    settings,
    syncAccountId: config && single ? single.lineAccountId : null,
    syncCohorts: config?.cohorts ?? [],
    configured,
    configBroken: configured && config === null,
  };
}

/** ゼロ分母は null (0% と区別 — Phase 1 §4-2)。分子が null (突合停止) でも null */
function conversionRate(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator === 0) return null;
  return numerator / denominator;
}

const ACCEPTED_STATUSES = ['accepted', 'confirmed', 'promoted'] as const;

/**
 * ダッシュボードの集計 (§7)。集計はすべてサーバー側 (Phase 1 §6-3 の契約)。
 * staff はここで 403 になる (画面側の出し分けは便宜で、認可の正はサーバー)。
 */
juku.get('/api/juku/dashboard', requireRole('owner', 'admin'), async (c) => {
  try {
    const url = new URL(c.req.url);
    const scope = await resolveDashboardCohorts(c.env.DB, url.searchParams.get('cohort'));
    if (scope.requestedUnknown) {
      return c.json({ success: false, error: '指定された期が見つかりません' }, 400);
    }
    const cohort = scope.cohort;
    const cohortSettings = scope.settings.filter((row) => row.cohort === cohort);
    const rounds = [...new Set(cohortSettings.map((row) => row.round))].sort((a, b) => a - b);

    // 選考ボードが URL に書く `round=all` は「絞り込みなし」。画面間で URL を
    // そのまま引き継げるように 400 にしない
    const roundParam = (url.searchParams.get('round') ?? '').trim();
    const round = roundParam === '' || roundParam === 'all' ? null : Number(roundParam);
    if (round !== null && (!Number.isInteger(round) || !rounds.includes(round))) {
      return c.json(
        { success: false, error: 'round はこの期の募集ラウンドで指定してください' },
        400,
      );
    }

    const nowJst = toJstString(new Date());
    const today = nowJst.slice(0, 10);

    // ── OA スコープの検証 (§7) ──
    // 応募側 OA。**round 指定でも cohort 全体で判定する** (§14-2 Z-3 の推奨修正 —
    // 空席が cohort 全体の契約なので、別 round の別 OA が混ざったまま数字を出さない)
    const applicationAccounts = [...new Set(cohortSettings.map((row) => row.line_account_id))];
    const multiAccountCohort = applicationAccounts.length > 1;
    const applicationAccountId = multiAccountCohort ? null : (applicationAccounts[0] ?? null);

    // 説明会側 OA。設定キーが無い状態 (OA 移管の途中 — §2.3) でも当該期の行から
    // 決める。`configured` とは別に扱う — 設定が無いこととデータが無いことは違う
    let seminarAccountId = scope.syncAccountId;
    if (!seminarAccountId && cohort) {
      const accounts = await listJukuSeminarCohortAccounts(c.env.DB, cohort);
      seminarAccountId = accounts.length === 1 ? accounts[0] : null;
    }
    const accountMismatch = Boolean(
      seminarAccountId && applicationAccountId && seminarAccountId !== applicationAccountId,
    );

    // 突合 (KPI 5 / 9 とバーの応募段以降) の前提は「説明会側 OA が確定していて、
    // 応募側 OA と一致する」こと。**説明会側が未確定なら算出しない** —
    // 0 を返すと「参加者ゼロ」と区別できず、転換率が 0.0% として出て
    // 「対象がいて全員が通過しなかった」の誤読になる (Phase 1 §4-2 のゼロ分母規則)
    const overlapBlocked = multiAccountCohort || accountMismatch || seminarAccountId === null;

    // 応募系は複数 OA 混在で母集団が定まらないので算出しない (§7)。
    // 認可・friend 解決が OA 単位である以上、複数 OA の応募を 1 本の数字に
    // 混ぜる正しい方法は存在しない
    const countApplications = async (
      statuses?: readonly string[],
    ): Promise<JukuDashboardPersonCount | null> => {
      if (multiAccountCohort) return null;
      if (!cohort) return { friends: 0, unlinked: 0 };
      return countJukuApplicationPersons(c.env.DB, { cohort, round, statuses });
    };

    // milestone は OA ごとに持つ。説明会側と応募側が別 OA でも日次は両方から集める
    // (突合と違い、段ごとに主体キーが分かれているので取り違えは起きない)
    const milestoneAccounts = [
      ...new Set(
        [seminarAccountId, applicationAccountId].filter((id): id is string => Boolean(id)),
      ),
    ];
    // 導線 URL 用のタグ名。id の解決は**作らずに引く**だけ (§7「タグ未作成なら null」) —
    // 閲覧しただけで期ごとのタグが生えるとタグ一覧が汚れる
    const tagNames = cohort ? seminarTagNames(cohort) : null;

    // ここまでで参照する OA が確定するので、残りの集計は 1 波でまとめて投げる
    // (直列にすると D1 の往復がそのまま画面の待ち時間になる)
    const [
      seminarRows,
      kpi,
      sessions,
      applicantsTotal,
      acceptedNow,
      confirmedNow,
      waitlisted,
      overlap,
      tagIds,
      bounds,
      syncStatusRaw,
      healthCounts,
      openSeats,
      paidCount,
    ] = await Promise.all([
      seminarAccountId && cohort
        ? countJukuSeminarRows(c.env.DB, { lineAccountId: seminarAccountId, cohort })
        : Promise.resolve(0),
      seminarAccountId && cohort
        ? aggregateJukuSeminarKpi(c.env.DB, {
            lineAccountId: seminarAccountId,
            cohort,
            now: nowJst,
          })
        : Promise.resolve(emptyJukuSeminarKpi()),
      seminarAccountId && cohort
        ? listJukuSeminarSessionStats(c.env.DB, { lineAccountId: seminarAccountId, cohort })
        : Promise.resolve([]),
      countApplications(),
      countApplications(ACCEPTED_STATUSES),
      countApplications(['confirmed']),
      countApplications(['waitlisted']),
      !overlapBlocked && seminarAccountId && cohort
        ? countJukuSeminarApplicationOverlap(c.env.DB, {
            lineAccountId: seminarAccountId,
            cohort,
            round,
          })
        : Promise.resolve(null),
      // 説明会タグに加えて KPI 8 の導線用に `塾<期>_入金済み` も同じ 1 文で引く
      tagNames || cohort
        ? getTagIdsByNames(c.env.DB, [
            ...(tagNames ? Object.values(tagNames) : []),
            ...(cohort ? [jukuTagName(cohort, 'paid')] : []),
          ])
        : Promise.resolve(new Map<string, string>()),
      cohort && milestoneAccounts.length > 0
        ? getJukuMilestoneDateBounds(c.env.DB, { lineAccountIds: milestoneAccounts, cohort })
        : Promise.resolve({ min: null, max: null }),
      seminarAccountId
        ? getAccountSetting(c.env.DB, seminarAccountId, JUKU_SEMINAR_SYNC_STATUS_KEY)
        : Promise.resolve(null),
      // 期未割り当ては実効 OA で絞る / integrity は integrity 一覧と同じ全件
      countJukuSeminarHealth(c.env.DB, { lineAccountId: seminarAccountId }),
      cohort ? countJukuOpenSeats(c.env.DB, cohort) : Promise.resolve(0),
      // KPI 8 決済完了数 (§12-4)。**held を除外しない** — held でも入金は完了して
      // おり、金額指標を狭めるのは上流ダッシュボード仕様 §4-1 の定義変更に当たる
      cohort
        ? countPaidPaymentsForCohort(c.env.DB, JUKU_TUITION_PURPOSE, cohort)
        : Promise.resolve(0),
    ]);

    const seminarLinked = seminarRows > 0;
    const status = parseJukuSeminarSyncStatus(syncStatusRaw);

    /** 突合停止時は null。説明会側が確定していて参加者が居ないだけなら 0 */
    const overlapCount = (value: number | undefined): number | null =>
      overlapBlocked ? null : (value ?? 0);

    const appliedCount = overlapCount(overlap?.applied);
    const acceptedCount = overlapCount(overlap?.accepted);
    const confirmedCount = overlapCount(overlap?.confirmed);

    // バーは「開催済みの申込者を起点にした一本の流れ」。各段の転換率の分母は
    // 必ず直前段の人数と一致する (Phase 1 §6-1 1)
    const stages: JukuDashboardFunnelStage[] = [
      {
        key: 'seminar_registered_held',
        count: kpi.registeredHeld,
        rate: null,
        unresolvedFriends: kpi.registeredHeldUnresolved,
      },
      {
        key: 'seminar_attended',
        count: kpi.attended,
        rate: conversionRate(kpi.attended, kpi.registeredHeld),
        unresolvedFriends: kpi.attendedUnresolved,
      },
      {
        key: 'applied',
        count: appliedCount,
        rate: conversionRate(appliedCount, kpi.attended),
        unresolvedFriends: 0,
      },
      {
        key: 'accepted',
        count: acceptedCount,
        rate: conversionRate(acceptedCount, appliedCount),
        unresolvedFriends: 0,
      },
      {
        key: 'confirmed',
        count: confirmedCount,
        rate: conversionRate(confirmedCount, acceptedCount),
        unresolvedFriends: 0,
      },
    ];

    // ── 日次推移 ──
    const cohortWindow = scope.syncCohorts.find((window) => window.cohort === cohort) ?? null;
    // round は日次に適用しない (milestone は round を持たない — 判断 #10)
    const dailyWindow = jukuDashboardDailyWindow({
      cohortFrom: cohortWindow?.from ?? null,
      cohortTo: cohortWindow?.to ?? null,
      minReachedOn: bounds.min,
      maxReachedOn: bounds.max,
      today,
    });
    const days = enumerateJstDays(dailyWindow);

    // 友だち追加は塾ファネルへの帰属を判定できない**参考系列** (OA 全体)。
    // ダッシュボードの主 OA (応募側 → 無ければ説明会側) を見る
    const friendAddAccountId = applicationAccountId ?? seminarAccountId;
    const [milestoneRows, friendAdds] = await Promise.all([
      cohort
        ? Promise.all(
            milestoneAccounts.map((accountId) =>
              aggregateJukuDailySeries(c.env.DB, accountId, cohort, dailyWindow),
            ),
          )
        : Promise.resolve([]),
      friendAddAccountId
        ? aggregateJukuFriendAddDaily(c.env.DB, {
            lineAccountId: friendAddAccountId,
            from: dailyWindow.from,
            to: dailyWindow.to,
          })
        : Promise.resolve([]),
    ]);

    const milestoneDaily = new Map<string, Map<string, number>>();
    for (const rows of milestoneRows) {
      for (const row of rows) {
        const byDay = milestoneDaily.get(row.stage) ?? new Map<string, number>();
        byDay.set(row.reached_on, (byDay.get(row.reached_on) ?? 0) + row.count);
        milestoneDaily.set(row.stage, byDay);
      }
    }

    const seriesOf = (
      key: JukuDashboardDailySeries['key'],
      byDay: Map<string, number>,
    ): JukuDashboardDailySeries => {
      const counts = days.map((day) => byDay.get(day) ?? 0);
      return { key, counts, total: counts.reduce((sum, count) => sum + count, 0) };
    };

    const dailySeries: JukuDashboardDailySeries[] = [
      seriesOf('seminar_registered', milestoneDaily.get('seminar_registered') ?? new Map()),
      seriesOf('seminar_attended', milestoneDaily.get('seminar_attended') ?? new Map()),
    ];
    // 複数 OA 混在では応募系の母集団が定まらない。0 の系列を描くと「設定異常で
    // 出せない」が「実測 0」に見えるので、**系列ごと落とす** (カードの null と同じ扱い)
    if (!multiAccountCohort) {
      dailySeries.push(seriesOf('applied', milestoneDaily.get('applied') ?? new Map()));
    }
    dailySeries.push(
      seriesOf('friend_add', new Map(friendAdds.map((row) => [row.day, row.count]))),
    );

    const response: JukuDashboardResponse = {
      cohort: cohort || null,
      cohorts: scope.cohorts,
      round,
      rounds,
      seminarLinked,
      seminarAccountId,
      applicationAccountId,
      funnel: {
        stages,
        // KPI 3' は 1 − 1' の恒等式 (Phase 1 §4-1)。別述語で数えると混在時に食い違う
        notYetHeld: kpi.registered - kpi.registeredHeld,
      },
      seminarTagIds: {
        applied: (tagNames && tagIds.get(tagNames.applied)) || null,
        attended: (tagNames && tagIds.get(tagNames.attended)) || null,
        notAttended: (tagNames && tagIds.get(tagNames.notAttended)) || null,
        cancelled: (tagNames && tagIds.get(tagNames.cancelled)) || null,
      },
      /** KPI 8 のクリック導線 (§12-4)。タグ未作成なら null で導線を出さない */
      paymentTagIds: {
        paid: (cohort && tagIds.get(jukuTagName(cohort, 'paid'))) || null,
      },
      daily: { days, series: dailySeries },
      cards: {
        applicantsTotal,
        acceptedNow,
        confirmedNow,
        waitlisted,
        // KPI 9 は分母が応募者全体 (KPI 5 とは分母が違う別指標 — Phase 1 §4-1)。
        // **未紐づけ M 件も分母に含む** — 分子に算入できないだけで応募者ではあるので
        // (Phase 1 §4-2「未紐づけ M 件は転換率の分子に含まれない」)、除くと上振れする
        seminarShare: conversionRate(
          appliedCount,
          applicantsTotal ? applicantsTotal.friends + applicantsTotal.unlinked : null,
        ),
        neverAttended: kpi.neverAttended,
        // 定員・配席は cohort 全体の契約なので round を適用しない
        openSeats,
        // KPI 8 決済完了数 (§12-4)。クリックで `塾<期>_入金済み` タグ絞り込みへ。
        // タグ側 (§8-3) は held を除くのでこの数と乖離し得る — 数字の正はカード側
        paidCount,
      },
      // ゼロ状態ではセッション表を出さない (Phase 1 §6-1 のゼロ状態)
      sessions: seminarLinked
        ? sessions.map((session) => ({
            sessionId: session.sessionId,
            sessionDate: session.sessionDate,
            registeredOnly: session.registeredOnly,
            attended: session.attended,
            cancelled: session.cancelled,
            // 分母はそのセッションの申込者 (参加 + 申込のみ)。ゼロ分母は「—」
            attendanceRate: conversionRate(
              session.attended,
              session.attended + session.registeredOnly,
            ),
          }))
        : [],
      health: {
        lastSuccessAt: status.lastSuccessAt ?? null,
        lastErrorAt: status.lastErrorAt ?? null,
        lastError: status.lastError ?? null,
        unassignedCount: healthCounts.unassigned,
        integrityCount: healthCounts.integrity,
        configured: scope.configured,
        configBroken: scope.configBroken,
        accountMismatch,
        multiAccountCohort,
      },
      syncConfig: { lineAccountId: scope.syncAccountId, cohorts: scope.syncCohorts },
    };

    return c.json({ success: true, data: response });
  } catch (err) {
    console.error('GET /api/juku/dashboard error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 受付処理の再実行 (§4.4) ─────────────────────────────────────────────────

juku.post('/api/juku/intake/retry', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{ formSubmissionId?: string }>();
    const formSubmissionId = body.formSubmissionId?.trim();
    if (!formSubmissionId) {
      return c.json({ success: false, error: 'formSubmissionId は必須です' }, 400);
    }

    const submission = await getFormSubmissionById(c.env.DB, formSubmissionId);
    if (!submission) {
      return c.json({ success: false, error: 'Form submission not found' }, 404);
    }
    const settings = await getJukuFormSettings(c.env.DB, submission.form_id);
    if (!settings) {
      return c.json({ success: false, error: '応募フォームの回答ではありません' }, 400);
    }
    const form = await getFormById(c.env.DB, submission.form_id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }

    // 応募行があれば、その friend_id が NULL でも「未紐づけが正」。submission 側の
    // friend へ落とすと、手動の紐づけ解除が再実行のたびに取り消される。
    // submission への fallback は応募行そのものが無い orphan の復旧に限る
    const existing = await getJukuApplicationByFormSubmissionId(c.env.DB, formSubmissionId);
    const friendId = existing ? existing.friend_id : (submission.friend_id ?? null);
    const friend = friendId
      ? await c.env.DB.prepare(`SELECT line_user_id FROM friends WHERE id = ?`)
          .bind(friendId)
          .first<{ line_user_id: string }>()
      : null;

    // 紐づけ解除で積み残した再構成 (unlink 側が記録する) をここで拾い直す
    const pendingPreviousFriendId = pendingDuplicateFriendId(existing?.integrity_error ?? null);

    const { application, failures } = await runJukuIntake(c.env, {
      form,
      settings,
      formSubmissionId,
      friendId,
      lineUserId: friend?.line_user_id ?? null,
      apiOrigin: new URL(c.req.url).origin,
    });

    const allFailures: Array<{ step: string; error: string }> = [...failures];
    if (pendingPreviousFriendId) {
      try {
        await reconcileDuplicates(c.env.DB, {
          ...application,
          friend_id: pendingPreviousFriendId,
        });
      } catch (err) {
        // 直らなければ記録を残し直す (runJukuIntake が自分の失敗だけで
        // integrity_error を上書きするので、拾い直せなくなるのを防ぐ)
        allFailures.push({
          step: 'duplicate',
          error: err instanceof Error ? err.message : String(err),
        });
        await setJukuApplicationIntegrityError(
          c.env.DB,
          application.id,
          JSON.stringify({
            at: toJstString(new Date()),
            failures: [
              ...failures,
              {
                step: 'duplicate',
                error: allFailures[allFailures.length - 1].error,
                previousFriendId: pendingPreviousFriendId,
              },
            ],
          }),
        );
      }
    }

    const actor = actorOf(c);
    await c.env.DB.prepare(
      `INSERT INTO juku_activity_log
         (id, application_id, kind, detail, actor_staff_id, actor_name, reason, created_at)
       VALUES (?, ?, 'intake_retry', ?, ?, ?, NULL,
               strftime('%Y-%m-%dT%H:%M:%f', 'now', '+9 hours'))`,
    )
      .bind(
        crypto.randomUUID(),
        application.id,
        JSON.stringify({ failures: allFailures.map((f) => f.step) }),
        actor.actorStaffId,
        actor.actorName,
      )
      .run();

    const latest = await getJukuApplicationById(c.env.DB, application.id);
    return c.json({
      success: true,
      data: {
        applicationId: application.id,
        integrityError: latest?.integrity_error ?? application.integrity_error,
        failures: allFailures,
      },
    });
  } catch (err) {
    console.error('POST /api/juku/intake/retry error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

juku.post('/api/juku/intake/confirm-resolve', requireRole('owner', 'admin'), async (c) => {
  try {
    const body = await c.req.json<{
      applicationId?: string;
      result?: 'sent' | 'failed';
      expectedRev?: string;
    }>();
    if (!body.applicationId || !body.expectedRev) {
      return c.json({ success: false, error: 'applicationId と expectedRev は必須です' }, 400);
    }
    if (body.result !== 'sent' && body.result !== 'failed') {
      return c.json({ success: false, error: "result は 'sent' / 'failed' で指定してください" }, 400);
    }

    const { applied } = await resolveJukuConfirmationManually(c.env.DB, {
      id: body.applicationId,
      expectedRev: body.expectedRev,
      result: body.result,
      actor: actorOf(c),
    });

    const latest = await getJukuApplicationWithAnswers(c.env.DB, body.applicationId);
    if (!latest) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '送信状態が既に解消されているか、他の操作と競合しました',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }
    return c.json({
      success: true,
      data: {
        ...serializeApplicationState(latest),
        confirmationStatus: latest.confirmation_status,
      },
    });
  } catch (err) {
    console.error('POST /api/juku/intake/confirm-resolve error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 診断 (§4.4) ─────────────────────────────────────────────────────────────
//
// 取り込み経路 (juku-diagnosis-sync) は I/F 合意待ちで未開通なので、通常は
// プールが空のまま動く。紐づけ・解除・対象外はすべて owner/admin 限定 ——
// 誤紐づけが「別人の当落通知」に直結するため (screens §5-1)。
//
// 自動確定はしない。どの操作も人の明示的な実行で、履歴に残す。

/**
 * 診断カードが読む JSON は解釈せずパースだけして返す (構造の正は docs/50 §5-2)。
 *
 * schemaVersion 2 では `resultUrl` が **payload ではなく封筒**の項目なので、
 * 行の列から明示的に載せる — payload だけ返すとカードの「全文を開く」導線が
 * 恒久的に消える。封筒メタも運営が全量に到達するための材料として添える
 */
function serializeDiagnosis(row: JukuDiagnosisRow) {
  return {
    id: row.id,
    externalId: row.external_id,
    lineUserId: row.line_user_id,
    applicationId: row.application_id,
    takenAt: row.taken_at,
    payload: parseAnswers(row.payload),
    receivedAt: row.received_at,
    linkKind: row.link_kind,
    superseded: Boolean(row.superseded),
    archived: Boolean(row.archived),
    resultUrl: row.result_url ?? null,
    schemaVersion: row.schema_version ?? null,
    engineVersion: row.engine_version ?? null,
    datasetVersion: row.dataset_version ?? null,
    respondentDisplayName: row.respondent_display_name ?? null,
    childGender: row.child_gender ?? null,
    integrityError: row.integrity_error ?? null,
  };
}

/** 応募の現在診断 (差し替え CAS の実値・競合時に返す最新状態) */
async function currentDiagnosisOf(
  db: D1Database,
  applicationId: string,
): Promise<JukuDiagnosisRow | null> {
  const rows = await listJukuDiagnosisForApplication(db, applicationId);
  return rows.find((row) => row.superseded === 0) ?? null;
}

// POST /api/juku/diagnosis/sync — 手動更新 / links 画面の「今すぐ同期」(§11-5)
//
// lineUserId 直指定と applicationId 経由の両方を受ける (画面によって手元にある
// 識別子が違う)。定期取得の窓・チェックポイントには影響しない
juku.post('/api/juku/diagnosis/sync', requireRole('owner', 'admin'), async (c) => {
  try {
    const parsed = await readJsonBody<{ lineUserId?: string; applicationId?: string }>(c);
    if (!parsed.ok) {
      return c.json({ success: false, error: 'リクエスト形式が不正です' }, 400);
    }
    let lineUserId = parsed.body.lineUserId ?? null;
    if (!lineUserId && parsed.body.applicationId) {
      const application = await getJukuApplicationById(c.env.DB, parsed.body.applicationId);
      if (!application) {
        return c.json({ success: false, error: 'Application not found' }, 404);
      }
      const friend = application.friend_id
        ? await getFriendById(c.env.DB, application.friend_id)
        : null;
      lineUserId = friend?.line_user_id ?? null;
      if (!lineUserId) {
        return c.json(
          { success: false, error: 'この応募は友だちに紐づいていないため照会できません' },
          400,
        );
      }
    }
    if (!lineUserId) {
      return c.json({ success: false, error: 'lineUserId または applicationId が必要です' }, 400);
    }

    // 診断側未設定は「同期した結果 0 件」ではなく skipped として区別して返す —
    // 画面が「連携が入っていない」と「受診がない」を混同しないため
    const result = await syncJukuDiagnosisForLineUser(c.env.DB, c.env, lineUserId);
    return c.json({ success: true, data: result });
  } catch (err) {
    console.error('POST /api/juku/diagnosis/sync error:', err);
    return c.json({ success: false, error: '診断結果の照会に失敗しました' }, 502);
  }
});

// GET /api/juku/diagnosis/unmatched — 未突合プール (?archived=1 で対象外処分済み)
juku.get('/api/juku/diagnosis/unmatched', requireRole('owner', 'admin'), async (c) => {
  try {
    const url = new URL(c.req.url);
    const archived = url.searchParams.get('archived') === '1';
    const rows = await listUnmatchedJukuDiagnosis(c.env.DB, { archived });

    return c.json({
      success: true,
      data: {
        archived,
        results: rows.map((row) => ({
          ...serializeDiagnosis(row),
          friendId: row.friend_id,
          friendDisplayName: row.friend_display_name,
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/juku/diagnosis/unmatched error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/diagnosis/:id/link — 紐づけ (既存最新があれば同一バッチで差し替え)
//
// 差し替えは「今この応募に付いている診断」を expectedCurrentDiagnosisId として
// 明示させる (null = 現在診断なしと認識)。画面が警告を出した時点の認識と実際が
// ずれていれば 409 — 差し替え確認を見ないまま既存診断を降格させない。
juku.post('/api/juku/diagnosis/:id/link', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const parsed = await readJsonBody<{
      applicationId?: unknown;
      expectedCurrentDiagnosisId?: unknown;
    }>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);

    const { applicationId, expectedCurrentDiagnosisId } = parsed.body;
    if (typeof applicationId !== 'string' || applicationId === '') {
      return c.json({ success: false, error: 'applicationId は必須です' }, 400);
    }
    if (
      !('expectedCurrentDiagnosisId' in parsed.body) ||
      !(typeof expectedCurrentDiagnosisId === 'string' || expectedCurrentDiagnosisId === null)
    ) {
      return c.json(
        {
          success: false,
          error:
            'expectedCurrentDiagnosisId は必須です (現在診断が無いと認識している場合は null)',
        },
        400,
      );
    }

    const diagnosis = await getJukuDiagnosisById(c.env.DB, id);
    if (!diagnosis) {
      return c.json({ success: false, error: '診断結果が見つかりません' }, 404);
    }
    const application = await getJukuApplicationById(c.env.DB, applicationId);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }

    const current = await currentDiagnosisOf(c.env.DB, applicationId);
    const conflict = (message: string) =>
      c.json(
        {
          success: false,
          error: message,
          code: 'conflict',
          data: { currentDiagnosis: current ? serializeDiagnosis(current) : null },
        },
        409,
      );

    // 既に紐づけ済み・対象外の結果はバッチに入れない (履歴の誤記録も同時に防ぐ)
    if (diagnosis.application_id || diagnosis.archived === 1 || diagnosis.superseded === 1) {
      return conflict('この診断結果は既に紐づけ済みか対象外です。一覧を再読込してください');
    }
    if ((current?.id ?? null) !== expectedCurrentDiagnosisId) {
      return conflict(
        current
          ? 'この応募には別の診断結果が紐づいています。差し替えになる点を確認してからやり直してください'
          : 'この応募の診断結果は解除済みです。最新の状態を確認してからやり直してください',
      );
    }

    const { linked, supersededCount } = await linkJukuDiagnosis(c.env.DB, {
      diagnosisId: id,
      applicationId,
      linkKind: 'manual',
      expectedCurrentDiagnosisId,
      actor: actorOf(c),
      snapshot: { externalId: diagnosis.external_id, takenAt: diagnosis.taken_at },
    });
    // 事前確認を通っても、読み取りとバッチの間に別の操作が入れば 0 行になる
    if (!linked) {
      const latestCurrent = await currentDiagnosisOf(c.env.DB, applicationId);
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: { currentDiagnosis: latestCurrent ? serializeDiagnosis(latestCurrent) : null },
        },
        409,
      );
    }

    const latest = await getJukuDiagnosisById(c.env.DB, id);
    // タグは紐づけ成功後に再読込した friend_id へ付ける — 読み取り (line 2329) と
    // このコミットの間に紐づけ解除・付け替えが割り込むと、事前に読んだ
    // application.friend_id は別人 (または null) を指し得る
    const refreshed = await getJukuApplicationById(c.env.DB, applicationId);
    const warnings = await attachDiagnosisTag(c, refreshed?.friend_id ?? null);

    // C6a (§11-6): docs/50 の「突合成立時」は**手動突合も含む**。ここでの失敗は
    // 毎分 runner が拾うので、送信結果で紐づけ自体を失敗にはしない
    try {
      await sendJukuDiagnosisResultUrlFor(c.env.DB, id, {
        accessTokenFor: async (lineAccountId) =>
          (await getLineAccountById(c.env.DB, lineAccountId))?.channel_access_token ??
          c.env.LINE_CHANNEL_ACCESS_TOKEN,
      });
    } catch (err) {
      console.error('juku-diagnosis C6a inline push (manual link) error:', err);
    }

    return c.json({
      success: true,
      data: {
        diagnosis: latest ? serializeDiagnosis(latest) : null,
        /** 既存の最新診断を過去受診へ降格した (差し替え) */
        replaced: supersededCount > 0,
      },
      warnings,
    });
  } catch (err) {
    console.error('POST /api/juku/diagnosis/:id/link error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/diagnosis/:id/unlink — 紐づけ解除 (未突合プールへ戻す)
juku.post('/api/juku/diagnosis/:id/unlink', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const diagnosis = await getJukuDiagnosisById(c.env.DB, id);
    if (!diagnosis) {
      return c.json({ success: false, error: '診断結果が見つかりません' }, 404);
    }
    const previousApplicationId = diagnosis.application_id;
    // 未突合・過去受診はそもそも解除の対象外 (差し替えの旧結果は応募参照を保つ)
    if (!previousApplicationId || diagnosis.superseded === 1) {
      return c.json(
        {
          success: false,
          error: 'この診断結果は紐づいていないか、過去受診として保持されています',
          code: 'conflict',
        },
        409,
      );
    }

    // 解除先を読み取り時点の応募に固定する。割り込みで別の応募に付け替わって
    // いた場合は 0 行になり、履歴が別人の応募に付くことがない
    const { unlinked } = await unlinkJukuDiagnosis(c.env.DB, {
      diagnosisId: id,
      expectedApplicationId: previousApplicationId,
      actor: actorOf(c),
      snapshot: { externalId: diagnosis.external_id, takenAt: diagnosis.taken_at },
    });
    if (!unlinked) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
        },
        409,
      );
    }

    const latest = await getJukuDiagnosisById(c.env.DB, id);
    return c.json({
      success: true,
      data: { diagnosis: latest ? serializeDiagnosis(latest) : null },
    });
  } catch (err) {
    console.error('POST /api/juku/diagnosis/:id/unlink error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/diagnosis/:id/archive — 対象外 (応募と無関係な結果を未突合から外す)
juku.post('/api/juku/diagnosis/:id/archive', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const diagnosis = await getJukuDiagnosisById(c.env.DB, id);
    if (!diagnosis) {
      return c.json({ success: false, error: '診断結果が見つかりません' }, 404);
    }

    const { applied } = await archiveJukuDiagnosis(c.env.DB, id);
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '紐づけ済みか、既に対象外です。一覧を再読込してください',
          code: 'conflict',
        },
        409,
      );
    }
    return c.json({ success: true, data: { id, archived: true } });
  } catch (err) {
    console.error('POST /api/juku/diagnosis/:id/archive error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/diagnosis/:id/unarchive — 対象外の取り消し
juku.post('/api/juku/diagnosis/:id/unarchive', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const diagnosis = await getJukuDiagnosisById(c.env.DB, id);
    if (!diagnosis) {
      return c.json({ success: false, error: '診断結果が見つかりません' }, 404);
    }

    const { applied } = await unarchiveJukuDiagnosis(c.env.DB, id);
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '紐づけ済みか、既に未突合です。一覧を再読込してください',
          code: 'conflict',
        },
        409,
      );
    }
    return c.json({ success: true, data: { id, archived: false } });
  } catch (err) {
    console.error('POST /api/juku/diagnosis/:id/unarchive error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 通知 (§4.3) ─────────────────────────────────────────────────────────────
//
// 画面が見せる件数と、サーバーが実際に送る集合を同じ関数から出す。誤送信 0 件の
// 要件は「画面の数と送信の実体がずれない」ことに依存している。

const NOTIFICATION_TYPE_SET = new Set<string>(NOTIFICATION_TYPES);

const isNotificationType = (value: unknown): value is JukuNotificationTypeCode =>
  typeof value === 'string' && NOTIFICATION_TYPE_SET.has(value);

interface NotificationContext {
  cohort: string;
  round: number;
  /** この期に設定のある募集ラウンド (RoundSelector の選択肢) */
  rounds: number[];
  /** 応募フォームと同じ OA。通知・テスト送信の両方でこれを使う (判断 #7) */
  lineAccountId: string;
  rows: BoardRow[];
  /** 内訳の serialize は宛先ごとに引くので、期の全件を毎回走査しないよう索引を持つ */
  viewById: Map<string, BoardApplication>;
  applications: JukuNotifierApplication[];
  notifications: JukuNotificationRow[];
  classes: JukuClassRow[];
  classStats: JukuClassStat[];
  overCapacityClasses: string[];
}

type NotificationContextResult =
  | { ok: true; ctx: NotificationContext }
  | { ok: false; status: 400 | 404; error: string };

function toNotifierApplication(row: BoardRow): JukuNotifierApplication {
  return {
    id: row.raw.id,
    round: row.raw.round,
    status: row.raw.status,
    classCode: row.raw.class_code,
    friendId: row.raw.friend_id,
    lineUserId: row.raw.friend_line_user_id,
    isFollowing: Boolean(row.raw.friend_is_following),
    duplicateKind: row.raw.duplicate_kind,
    applicantName: row.view.applicantName,
  };
}

/**
 * 通知の判断材料を 1 回で揃える。期は必須 (別期の混在防止 — §4.3)。
 * ラウンド未指定は「進行中のラウンド」= 設定のある最大ラウンドを既定にする
 * (screens §4-2 の RoundSelector の既定と同じ)。
 */
async function loadNotificationContext(
  db: D1Database,
  input: { cohort: unknown; round: unknown },
): Promise<NotificationContextResult> {
  // 型は入口で潰す。数値の cohort が来ると trim() で TypeError になり、
  // 入力の誤りが 500 (障害) として出てしまう
  if (input.cohort != null && typeof input.cohort !== 'string') {
    return { ok: false, status: 400, error: 'cohort は文字列で指定してください' };
  }
  const cohort = input.cohort?.trim();
  if (!cohort) {
    return { ok: false, status: 400, error: 'cohort は必須です' };
  }

  const settings = (await getJukuFormSettingsList(db)).filter((s) => s.cohort === cohort);
  if (settings.length === 0) {
    return { ok: false, status: 404, error: 'この期の募集ラウンド設定がありません' };
  }
  const rounds = [...new Set(settings.map((s) => s.round))].sort((a, b) => a - b);

  let round = rounds[rounds.length - 1];
  if (input.round != null && input.round !== '') {
    const parsed = Number(input.round);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, status: 400, error: 'round は 1 以上の整数で指定してください' };
    }
    round = parsed;
  }
  const setting = settings.find((s) => s.round === round);
  if (!setting) {
    return { ok: false, status: 404, error: 'この募集ラウンドの設定がありません' };
  }

  const [classes, rawRows, notifications] = await Promise.all([
    listJukuClasses(db, cohort),
    listJukuApplications(db, { cohort }),
    listJukuNotificationsForCohort(db, cohort),
  ]);
  const rows = rawRows.map((row) => toBoardRow(row));
  // 充足数・超過の定義は選考ボードと 1 か所で共有する (n/4 と通知のブロック判定が
  // 食い違うと、配席ボードで解消したのに送信できない、が起きる)
  const classStats = buildClassStats(classes, rows.filter((row) => !isDuplicateOld(row)));

  return {
    ok: true,
    ctx: {
      cohort,
      round,
      rounds,
      lineAccountId: setting.line_account_id,
      rows,
      viewById: new Map(rows.map((row) => [row.raw.id, row.view])),
      applications: rows.map(toNotifierApplication),
      notifications,
      classes,
      classStats,
      overCapacityClasses: classStats.filter((cls) => cls.isOver).map((cls) => cls.code),
    },
  };
}

/**
 * リクエスト本文の読み取り。壊れた JSON で `c.req.json()` が例外を投げると、
 * 呼び出し側の入力ミスが 500 (障害の合図) として出てしまう。読めない本文は
 * 入力エラーとして 400 に落とす。
 */
async function readJsonBody<T>(c: Context<Env>): Promise<{ ok: true; body: T } | { ok: false }> {
  try {
    const body = await c.req.json<T>();
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false };
    return { ok: true, body };
  } catch {
    return { ok: false };
  }
}

const BAD_BODY = { success: false, error: 'リクエストの形式が不正です' } as const;

/** 内訳行。解消導線 (紐づけ・代替連絡・手動確認) に要る値だけを返す */
function serializeNotificationTarget(entry: JukuExcludedTarget, ctx: NotificationContext) {
  const view = ctx.viewById.get(entry.application.id) ?? null;
  return {
    applicationId: entry.application.id,
    applicantName: entry.application.applicantName,
    status: entry.application.status,
    classCode: entry.application.classCode,
    friendId: entry.application.friendId,
    /** 代替連絡の記録に要る楽観トークン */
    rev: view?.rev ?? null,
    email: view?.email ?? null,
    phone: view?.phone ?? null,
    notificationId: entry.notification?.id ?? null,
    notificationResult: entry.notification?.result ?? null,
    failureReason: entry.notification?.failure_reason ?? null,
  };
}

function serializeSendableTarget(application: JukuNotifierApplication, ctx: NotificationContext) {
  return serializeNotificationTarget({ application, notification: null }, ctx);
}

/**
 * run の完了評価 (§2.1)。expected_targets の全員に確定状態の宛先行があるときだけ
 * 確定させる。ループ途中の部分的な子行だけで完了化しない。
 *
 * 確定後の status は「失敗が 1 件でもあれば failed、なければ done」とする
 * (alt_contact は失敗として数えない)。
 */
async function evaluateNotificationRun(
  db: D1Database,
  run: JukuNotificationRunRow,
): Promise<{
  run: JukuNotificationRunRow;
  unresolved: JukuNotificationRow[];
  /** 宛先行が作られなかった expected_target (未着手) の件数 */
  untouched: number;
  finalized: 'done' | 'failed' | null;
}> {
  const rows = await listJukuNotificationsByRun(db, run.id);
  const expected = parseExpectedTargets(run);
  const settled = new Set(
    rows
      .filter((row) => ['success', 'failed', 'alt_contact'].includes(row.result))
      .map((row) => row.application_id),
  );
  const unresolved = rows.filter((row) => row.result === 'sending' || row.result === 'unknown');
  const untouched = expected.filter((target) => !rows.some((r) => r.application_id === target.applicationId)).length;

  let finalized: 'done' | 'failed' | null = null;
  if (run.status === 'running' && expected.every((target) => settled.has(target.applicationId))) {
    const status = rows.some((row) => row.result === 'failed') ? 'failed' : 'done';
    if (await finalizeJukuNotificationRun(db, run.id, status)) finalized = status;
  }

  return { run, unresolved, untouched, finalized };
}

function serializeRun(
  run: JukuNotificationRunRow,
  evaluated: { unresolved: JukuNotificationRow[]; untouched: number; finalized: string | null },
  ctx: NotificationContext,
) {
  const nameOf = (applicationId: string): string | null =>
    ctx.viewById.get(applicationId)?.applicantName ?? null;
  return {
    id: run.id,
    cohort: run.cohort,
    round: run.round,
    type: run.type,
    status: evaluated.finalized ?? run.status,
    startedAt: run.started_at,
    actorName: run.actor_name,
    untouchedCount: evaluated.untouched,
    unresolved: evaluated.unresolved.map((row) => ({
      notificationId: row.id,
      applicationId: row.application_id,
      applicantName: nameOf(row.application_id),
      result: row.result,
      createdAt: row.created_at,
    })),
  };
}

/** 種別 1 つ分のサマリー。ウィザードの ①カード と ②内訳 が同じ値を読む */
function buildTypeSummary(ctx: NotificationContext, type: JukuNotificationTypeCode) {
  const classified = classifyNotificationTargets(ctx.applications, ctx.notifications, {
    type,
    round: ctx.round,
  });
  const counts = breakdownCounts(classified.breakdown);
  return {
    classified,
    payload: {
      type,
      targetCount: classified.targets.length,
      sendableCount: classified.sendable.length,
      counts,
      capacityBlocked: isCapacityBlocked(type, ctx.overCapacityClasses),
      sendable: classified.sendable.map((app) => serializeSendableTarget(app, ctx)),
      breakdown: {
        duplicateOld: classified.breakdown.duplicateOld.map((e) => serializeNotificationTarget(e, ctx)),
        duplicateNew: classified.breakdown.duplicateNew.map((e) => serializeNotificationTarget(e, ctx)),
        alreadySent: classified.breakdown.alreadySent.map((e) => serializeNotificationTarget(e, ctx)),
        failed: classified.breakdown.failed.map((e) => serializeNotificationTarget(e, ctx)),
        unknown: classified.breakdown.unknown.map((e) => serializeNotificationTarget(e, ctx)),
        unlinked: classified.breakdown.unlinked.map((e) => serializeNotificationTarget(e, ctx)),
        blocked: classified.breakdown.blocked.map((e) => serializeNotificationTarget(e, ctx)),
      },
    },
  };
}

// GET /api/juku/notifications/summary — 種別ごとの 対象 / 送信できる / 内訳 7 種
juku.get('/api/juku/notifications/summary', async (c) => {
  try {
    const url = new URL(c.req.url);
    const loaded = await loadNotificationContext(c.env.DB, {
      cohort: url.searchParams.get('cohort'),
      round: url.searchParams.get('round'),
    });
    if (!loaded.ok) return c.json({ success: false, error: loaded.error }, loaded.status);
    const { ctx } = loaded;

    // 未解消 run の完了評価はここで行う (ループ途中で落ちた run を画面を開くたびに
    // 確定させる。時間経過での自動 failed 化はしない — §2.1)
    const activeRuns = await listActiveJukuNotificationRuns(c.env.DB, ctx.cohort);
    const runsByType = new Map<string, ReturnType<typeof serializeRun>>();
    for (const run of activeRuns) {
      const evaluated = await evaluateNotificationRun(c.env.DB, run);
      if (evaluated.finalized) continue;
      runsByType.set(run.type, serializeRun(run, evaluated, ctx));
    }

    return c.json({
      success: true,
      data: {
        cohort: ctx.cohort,
        round: ctx.round,
        rounds: ctx.rounds,
        lineAccountId: ctx.lineAccountId,
        classes: ctx.classStats,
        overCapacityClasses: ctx.overCapacityClasses,
        types: NOTIFICATION_TYPES.map((type) => ({
          ...buildTypeSummary(ctx, type).payload,
          activeRun: runsByType.get(type) ?? null,
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/juku/notifications/summary error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/** 受信時点では未検証。型の絞り込みは各ルートの入口で行う */
interface NotificationSendBody {
  cohort?: unknown;
  round?: unknown;
  type?: unknown;
  templateId?: unknown;
  variables?: unknown;
  /** 入金締切の暦日。決済リンクを含む当選通知でだけ必須 (§7・繰り上げは自動) */
  paymentDueAt?: unknown;
}

/** 3 hash の材料。テストと本送信が同じ関数から作る (ずれたら永久に 409 になる) */
async function buildTestHashes(input: {
  messageType: string;
  content: string;
  variables: Record<string, string>;
  snapshots: ReturnType<typeof targetSnapshotOf>[];
  counts: Record<string, number>;
}): Promise<{ templateContentHash: string; variablesHash: string; targetsHash: string }> {
  const [templateContentHash, variablesHash, targetsHash] = await Promise.all([
    hashTemplateContent(input.messageType, input.content),
    hashVariables(input.variables),
    hashTargets(input.snapshots, input.counts),
  ]);
  return { templateContentHash, variablesHash, targetsHash };
}

/** 手入力変数は文字列だけを受ける (オブジェクトを混ぜると hash と展開がずれる) */
function readVariables(raw: unknown): Record<string, string> | null {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') return null;
    // 自動変数は手入力で上書きさせない。展開は手入力を後勝ちで重ねるので、
    // payment_url が混ざると発行済みの決済 URL が呼び出し側の値に化ける
    if ((AUTO_VARIABLE_KEYS as readonly string[]).includes(key)) continue;
    out[key] = value;
  }
  return out;
}

interface RenderedTarget {
  application: JukuNotifierApplication;
  rendered: RenderedMessage;
}

/**
 * テンプレートと変数の受け入れ検査 (テスト・本送信で同じものを通す)。
 * 送信不能・文面が壊れる条件をここで全部落として、以降は「送れる本文」だけを扱う。
 */
function validateTemplateInput(
  template: { message_type: string; message_content: string },
  type: JukuNotificationTypeCode,
  variables: Record<string, string>,
): { success: false; error: string; code: string; data?: unknown } | null {
  if (!isSupportedTemplateType(template.message_type)) {
    return {
      success: false,
      error: `このテンプレートの形式 (${template.message_type}) では通知を送れません。テキストまたは Flex のテンプレートを選んでください`,
      code: 'unsupported_template_type',
    };
  }

  const forbidden = forbiddenVariablesIn(type, template.message_content);
  if (forbidden.length > 0) {
    return {
      success: false,
      error: `繰り上げ当選の文面では ${forbidden.map((k) => `{{${k}}}`).join(', ')} を使えません。期限は「ご連絡から 48 時間以内」の相対表現にしてください`,
      code: 'forbidden_variable',
      data: { forbidden },
    };
  }

  // 許可リスト方式 (判断 #7)。落選・補欠の文面に ¥98,000 の決済リンクが
  // 載る事故を、run を切る前にここで落とす
  const restricted = restrictedVariablesIn(type, template.message_content);
  if (restricted.length > 0) {
    return {
      success: false,
      error: `この通知種別の文面では ${restricted.map((k) => `{{${k}}}`).join(', ')} を使えません。決済リンクは当選・繰り上げ当選の文面でのみ使えます`,
      code: 'restricted_variable',
      data: { restricted },
    };
  }

  // 空文字・空白だけの入力は未入力として扱う (置換自体は成功してしまうため、
  // ここで止めないと氏名や期限が抜けた本文がそのまま届く)
  const missing = missingVariableValues(template.message_content, variables);
  if (missing.length > 0) {
    return {
      success: false,
      error: `差し込み変数が未入力です: ${missing.join(', ')}`,
      code: 'variables_missing',
      data: { missing },
    };
  }
  return null;
}

/** 宛先ごとに自動変数 + 手入力変数を展開する。展開できない宛先は送信させない */
function renderForTargets(
  ctx: NotificationContext,
  sendable: JukuNotifierApplication[],
  template: { message_type: string; message_content: string },
  variables: Record<string, string>,
): { rendered: RenderedTarget[]; missing: Array<{ applicationId: string; applicantName: string | null; keys: string[] }> } {
  const rendered: RenderedTarget[] = [];
  const missing: Array<{ applicationId: string; applicantName: string | null; keys: string[] }> = [];
  for (const application of sendable) {
    const result = renderTemplate(template.message_type, template.message_content, {
      ...buildAutoVariables(application, ctx.classStats),
      ...variables,
    });
    if (!result.ok || result.rendered.missing.length > 0) {
      missing.push({
        applicationId: application.id,
        applicantName: application.applicantName,
        keys: result.ok ? result.rendered.missing : [result.reason],
      });
      continue;
    }
    rendered.push({ application, rendered: result.rendered });
  }
  return { rendered, missing };
}

/** 発行できなかった事由を、通知行の失敗理由と画面表示に使う文へ写像する */
const PAYMENT_ISSUE_FAILURE_TEXT: Record<PaymentIssueRejection, string> = {
  application_not_found: '応募が見つからないため決済リンクを発行できませんでした',
  status_not_payable: '支払対象外の応募状態のため決済リンクを発行できませんでした',
  duplicate_application: '重複マークされた応募のため決済リンクを発行できませんでした',
  friend_not_linked: 'LINE 未紐づけのため決済リンクを発行できませんでした',
  purpose_unavailable: '決済商品マスタが未設定のため決済リンクを発行できませんでした',
  due_at_required: '入金期限が未指定のため決済リンクを発行できませんでした',
  due_at_invalid: '入金期限の形式が不正なため決済リンクを発行できませんでした',
  // 一括送信で年を打ち間違えた場合など。**宛先ごとに止まる**ので、期の全当選者へ
  // 「発行した瞬間に失効しているリンク」を配る事故にはならない (P1-RT3)
  due_at_past: '入金期限が過去の日時のため決済リンクを発行できませんでした',
  due_at_conflict:
    '既に別の期限で有効な決済があるため発行できませんでした (期限の変更は延長操作から)',
};

/**
 * §7 の決済リンク送付フック。宛先ごとの発行・実 URL での再レンダリング・push
 * 直前の再確認・取消補償をここにまとめ、宛先ループ (juku-notifier) には決済
 * ドメインを持ち込まない。
 *
 * どのフックも例外を投げない — 1 宛先の後始末の失敗で残りの宛先の送信まで
 * 巻き添えにしない。失敗した決済行は pending のまま残り、管理操作で回収できる。
 */
function buildPaymentLinkHooks(
  c: Context<Env>,
  input: {
    ctx: NotificationContext;
    type: JukuNotificationTypeCode;
    template: { message_type: string; message_content: string };
    variables: Record<string, string>;
    /** 当選 = 管理者が指定した入金締切。繰り上げ = null (発行時 +48h の暫定値) */
    dueAt: string | null;
    workerUrl: string;
  },
): PaymentLinkHooks {
  const db = c.env.DB;
  // 応募行は選考ボードの読み込みで既に手元にある。宛先ごとに引き直すと
  // サブリクエストが宛先数だけ増え、判断 #24 の上限を無駄に食う
  const rowById = new Map(input.ctx.rows.map((row) => [row.raw.id, row.raw]));

  return {
    async issue(application) {
      try {
        const row = rowById.get(application.id);
        if (!row) {
          return { ok: false, reason: PAYMENT_ISSUE_FAILURE_TEXT.application_not_found };
        }
        // 無効化されたリンクはトークンが同じまま復活しないので、発行せず落とす。
        // 無効化中の URL を本文に載せない (§7)
        const existing = await getPaymentLinkByTarget(db, JUKU_TUITION_PURPOSE, application.id);
        if (existing?.revoked) {
          return { ok: false, reason: '決済リンクが無効化されているため送信できませんでした' };
        }

        const issued = await issueJukuTuitionPaymentForApplication(db, row, {
          dueAt: input.dueAt,
        });
        if (!issued.ok) {
          return { ok: false, reason: PAYMENT_ISSUE_FAILURE_TEXT[issued.reason] };
        }
        return {
          ok: true,
          paymentId: issued.payment.id,
          paymentUrl: paymentLinkUrl(input.workerUrl, issued.link.token),
          created: issued.created,
        };
      } catch (err) {
        console.error('juku notification: payment issue failed:', err);
        return { ok: false, reason: '決済リンクの発行に失敗しました' };
      }
    },

    render(application, paymentUrl) {
      const result = renderTemplate(input.template.message_type, input.template.message_content, {
        ...buildAutoVariables(application, input.ctx.classStats, paymentUrl),
        ...input.variables,
      });
      return result.ok && result.rendered.missing.length === 0 ? result.rendered : null;
    },

    async isSendable(paymentId) {
      try {
        const payment = await getPaymentById(db, paymentId);
        if (!payment) return false;
        if (payment.status !== 'pending' && payment.status !== 'paid') return false;
        const link = await getPaymentLinkByTarget(db, payment.purpose, payment.target_id);
        return link !== null && !link.revoked;
      } catch (err) {
        // 確認できないまま送るより送らない方へ倒す。トークンは不変なので、
        // §12-1 の個別送信で同じ URL を送り直せる
        console.error('juku notification: payment liveness check failed:', err);
        return false;
      }
    },

    async syncDueAt(paymentId, deadline) {
      try {
        await updatePaymentDueAt(db, paymentId, deadline);
      } catch (err) {
        // 失敗は暫定値 (発行時 +48h) 残置。数分早いだけの安全側に倒れる (§7)
        console.error('juku notification: payment due_at sync failed:', err);
      }
    },

    async cancel(paymentId, applicationId) {
      try {
        const canceled = await cancelPaymentIfUndelivered(db, {
          paymentId,
          applicationId,
          notificationType: input.type,
        });
        if (!canceled) return;

        // 取消できた行に Session が残っていると、不変トークン経由で並行発行された
        // Session が取消後も支払可能なまま残る (§6-1)
        const payment = await getPaymentById(db, paymentId);
        if (!payment?.stripe_session_id) return;
        const stripeClient = resolveStripeClient(c.env);
        if (!stripeClient) return;
        await stripeClient.expireCheckoutSession(payment.stripe_session_id);
      } catch (err) {
        // expire 失敗はログのみ。支払われても §5-4 の 2 段 CAS が held で受ける
        console.error('juku notification: payment cancel compensation failed:', err);
      }
    },
  };
}

// POST /api/juku/notifications/test — テスト送信 (成功時に 3 hash を保存)
juku.post('/api/juku/notifications/test', requireRole('owner', 'admin'), async (c) => {
  try {
    const parsed = await readJsonBody<NotificationSendBody>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);
    const body = parsed.body;
    if (!isNotificationType(body.type)) {
      return c.json({ success: false, error: '通知種別が不正です' }, 400);
    }
    if (typeof body.templateId !== 'string' || !body.templateId) {
      return c.json({ success: false, error: 'templateId は必須です' }, 400);
    }
    const variables = readVariables(body.variables);
    if (!variables) {
      return c.json({ success: false, error: '差し込み変数は文字列で指定してください' }, 400);
    }

    const loaded = await loadNotificationContext(c.env.DB, {
      cohort: body.cohort ?? null,
      round: body.round ?? null,
    });
    if (!loaded.ok) return c.json({ success: false, error: loaded.error }, loaded.status);
    const { ctx } = loaded;

    const template = await getTemplateById(c.env.DB, body.templateId);
    if (!template) return c.json({ success: false, error: 'Template not found' }, 404);

    const invalid = validateTemplateInput(template, body.type, variables);
    if (invalid) return c.json(invalid, 400);

    const { classified, payload } = buildTypeSummary(ctx, body.type);

    // 文面の確認は実際の宛先で行う。送信できる人がいなければ対象の先頭で代用し、
    // それも無ければ変数なしで描く (この段階では ⑤ に進めないので実害はない)
    const sample = classified.sendable[0] ?? classified.targets[0] ?? null;
    const rendering = renderTemplate(template.message_type, template.message_content, {
      // テスト送信では決済を発行しない (判断 #9)。payment_url はプレースホルダ
      ...(sample
        ? buildAutoVariables(sample, ctx.classStats)
        : {
            name: '',
            class: '',
            classTime: '',
            classSchedule: '',
            payment_url: PAYMENT_URL_PLACEHOLDER,
          }),
      ...variables,
    });
    if (!rendering.ok) {
      return c.json(
        {
          success: false,
          error:
            rendering.reason === 'invalid_flex'
              ? 'Flex テンプレートの JSON が壊れています。テンプレート管理で修正してください'
              : 'このテンプレートの形式では通知を送れません',
          code: rendering.reason,
        },
        400,
      );
    }
    const preview = rendering.rendered;

    const recipients = await listTestRecipients(c.env.DB, ctx.lineAccountId);
    if (recipients.length === 0) {
      return c.json(
        {
          success: false,
          error: 'テスト送信先が設定されていません (LINEアカウント設定で登録してください)',
          code: 'no_test_recipients',
        },
        400,
      );
    }

    const account = await getLineAccountById(c.env.DB, ctx.lineAccountId);
    const accessToken = account?.channel_access_token ?? c.env.LINE_CHANNEL_ACCESS_TOKEN;
    const { LineClient } = await import('@line-crm/line-sdk');
    const { buildMessage } = await import('../services/step-delivery.js');
    const lineClient = new LineClient(accessToken);

    // text だけ本文の先頭にテスト表示を足す (Flex は構造を壊さないため素のまま)。
    // 既存のテスト配信 (broadcasts) と同じ扱い
    const testContent =
      preview.messageType === 'text' ? `【テスト送信】\n${preview.content}` : preview.content;
    const message = buildMessage(preview.messageType, testContent);

    const results: Array<{ friendId: string; displayName: string | null; ok: boolean; error: string | null }> = [];
    let sent = 0;
    let failed = 0;
    for (const recipient of recipients) {
      try {
        await lineClient.pushMessage(recipient.line_user_id, [message]);
        sent += 1;
        results.push({ friendId: recipient.id, displayName: recipient.display_name, ok: true, error: null });
        await c.env.DB.prepare(
          `INSERT INTO messages_log
             (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id,
              delivery_type, source, line_account_id, created_at)
           VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, 'test', 'juku_notification', ?, ?)`,
        )
          .bind(
            crypto.randomUUID(),
            recipient.id,
            preview.messageType,
            testContent,
            ctx.lineAccountId,
            toJstString(new Date()),
          )
          .run();
      } catch (err) {
        failed += 1;
        results.push({
          friendId: recipient.id,
          displayName: recipient.display_name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 「1 件も届いていないテスト」でゲートを開けない (screens §4-4 ガード③)
    const success = sent >= 1 && failed === 0;
    if (success) {
      const hashes = await buildTestHashes({
        messageType: template.message_type,
        content: template.message_content,
        variables,
        snapshots: classified.sendable.map(targetSnapshotOf),
        counts: payload.counts,
      });
      await saveJukuNotificationTest(c.env.DB, {
        cohort: ctx.cohort,
        round: ctx.round,
        type: body.type,
        templateId: template.id,
        templateContentHash: hashes.templateContentHash,
        variablesHash: hashes.variablesHash,
        targetsHash: hashes.targetsHash,
        actorStaffId: actorOf(c).actorStaffId,
      });
    }

    return c.json({
      success: true,
      data: { sent, failed, results, testPassed: success, testedAt: toJstString(new Date()) },
    });
  } catch (err) {
    console.error('POST /api/juku/notifications/test error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

async function listTestRecipients(
  db: D1Database,
  lineAccountId: string,
): Promise<Array<{ id: string; line_user_id: string; display_name: string | null }>> {
  const raw = await getAccountSetting(db, lineAccountId, 'test_recipients');
  if (!raw) return [];
  let friendIds: string[] = [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) friendIds = parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
  if (friendIds.length === 0) return [];
  const placeholders = friendIds.map(() => '?').join(',');
  const result = await db
    .prepare(
      `SELECT id, line_user_id, display_name FROM friends WHERE id IN (${placeholders})`,
    )
    .bind(...friendIds)
    .all<{ id: string; line_user_id: string; display_name: string | null }>();
  return result.results.filter((row) => Boolean(row.line_user_id));
}

// POST /api/juku/notifications/send — 本送信 (サーバー側ゲート → run claim → 宛先ループ)
juku.post('/api/juku/notifications/send', requireRole('owner', 'admin'), async (c) => {
  try {
    const parsed = await readJsonBody<NotificationSendBody>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);
    const body = parsed.body;
    if (!isNotificationType(body.type)) {
      return c.json({ success: false, error: '通知種別が不正です' }, 400);
    }
    if (typeof body.templateId !== 'string' || !body.templateId) {
      return c.json({ success: false, error: 'templateId は必須です' }, 400);
    }
    const variables = readVariables(body.variables);
    if (!variables) {
      return c.json({ success: false, error: '差し込み変数は文字列で指定してください' }, 400);
    }

    const loaded = await loadNotificationContext(c.env.DB, {
      cohort: body.cohort ?? null,
      round: body.round ?? null,
    });
    if (!loaded.ok) return c.json({ success: false, error: loaded.error }, loaded.status);
    const { ctx } = loaded;
    const type = body.type;

    const template = await getTemplateById(c.env.DB, body.templateId);
    if (!template) return c.json({ success: false, error: 'Template not found' }, 404);

    const invalid = validateTemplateInput(template, type, variables);
    if (invalid) return c.json(invalid, 400);

    // §7。決済リンクを差し込む文面のときだけ発行フローに乗せる (裁定 — M-A4)。
    // 当選は入金締切の暦日が業務入力で、自動計算の根拠がデータモデルに無い。
    // 繰り上げは発行時 +48h の暫定値を入れて送信成功後に実期限へ寄せる
    const withPaymentLink = usesPaymentUrl(template.message_content);
    let paymentDueAt: string | null = null;
    if (withPaymentLink && type === 'accepted') {
      if (typeof body.paymentDueAt !== 'string' || !body.paymentDueAt.trim()) {
        return c.json(
          {
            success: false,
            error: '決済リンクを含む当選通知には入金期限 (paymentDueAt) の指定が必要です',
            code: 'payment_due_at_required',
          },
          400,
        );
      }
      paymentDueAt = normalizeDueAt(body.paymentDueAt);
      if (!paymentDueAt) {
        return c.json(
          { success: false, error: '入金期限の形式が不正です', code: 'payment_due_at_invalid' },
          400,
        );
      }
      // 過去日は**ルート冒頭で 400 にする** (P2)。宛先ごとの due_at_past failure だと、年の
      // 打ち間違えで期の全当選者に「発行した瞬間に失効するリンク」を配ろうとして全件 failed
      // になり運用が止まる。送信を始める前に気づかせる (発行 API と同じ規則)
      if (paymentDueAt <= jstNow()) {
        return c.json(
          { success: false, error: '入金期限が過去の日時です', code: 'payment_due_at_past' },
          400,
        );
      }
    }

    const { classified, payload } = buildTypeSummary(ctx, type);

    // ② 当選系は期内の定員超過ゼロが前提 (spec §7.4.2)
    if (isCapacityBlocked(type, ctx.overCapacityClasses)) {
      return c.json(
        {
          success: false,
          error: `定員を超えているクラスがあります (${ctx.overCapacityClasses.join(', ')})。配席を解消してから送信してください`,
          code: 'capacity_over',
          data: { overCapacityClasses: ctx.overCapacityClasses },
        },
        409,
      );
    }

    // ① 直近テストの 3 hash と現在値の一致 (テスト後の変更を検知する)
    const hashes = await buildTestHashes({
      messageType: template.message_type,
      content: template.message_content,
      variables,
      snapshots: classified.sendable.map(targetSnapshotOf),
      counts: payload.counts,
    });
    const test = await getLatestJukuNotificationTest(c.env.DB, {
      cohort: ctx.cohort,
      round: ctx.round,
      type,
    });
    const mismatch = testMismatchOf(test, template.id, hashes);
    if (mismatch) {
      return c.json(
        {
          success: false,
          error:
            test == null
              ? 'テスト送信を実行すると送信できます'
              : 'テスト送信のあとで内容・対象が変わりました。テストからやり直してください',
          code: 'test_required',
          data: { mismatch },
        },
        409,
      );
    }

    const { rendered, missing } = renderForTargets(ctx, classified.sendable, template, variables);
    if (missing.length > 0) {
      return c.json(
        {
          success: false,
          error: '差し込み変数を展開できない応募者がいます',
          code: 'variables_missing',
          data: { missing },
        },
        400,
      );
    }

    // ③ run claim。running が残っていれば 409 + 未確定宛先一覧への導線を返す
    const actor = actorOf(c);
    const snapshots = rendered.map((target) => targetSnapshotOf(target.application));
    const claim = await claimJukuNotificationRun(c.env.DB, {
      cohort: ctx.cohort,
      round: ctx.round,
      type,
      variableValues: JSON.stringify(variables),
      expectedTargets: snapshots,
      actorStaffId: actor.actorStaffId,
      actorName: actor.actorName,
    });
    if (!claim.ok) {
      const running = claim.run;
      return c.json(
        {
          success: false,
          error: '前回の送信がまだ終わっていません。未確定の宛先を解消してから実行してください',
          code: 'run_running',
          data: running
            ? serializeRun(running, await evaluateNotificationRun(c.env.DB, running), ctx)
            : null,
        },
        409,
      );
    }

    const { outcomes, abortedByCapacity, abortedByLimit } = await executeNotificationSend(
      { DB: c.env.DB, LINE_CHANNEL_ACCESS_TOKEN: c.env.LINE_CHANNEL_ACCESS_TOKEN },
      {
        runId: claim.run.id,
        cohort: ctx.cohort,
        type,
        templateId: template.id,
        lineAccountId: ctx.lineAccountId,
        accessToken:
          (await getLineAccountById(c.env.DB, ctx.lineAccountId))?.channel_access_token ??
          c.env.LINE_CHANNEL_ACCESS_TOKEN,
        actorStaffId: actor.actorStaffId,
        actorName: actor.actorName,
        targets: rendered.map((target) => ({
          application: target.application,
          rendered: target.rendered,
        })),
        payment: withPaymentLink
          ? buildPaymentLinkHooks(c, {
              ctx,
              type,
              template,
              variables,
              dueAt: paymentDueAt,
              workerUrl: c.env.WORKER_URL || new URL(c.req.url).origin,
            })
          : undefined,
      },
    );

    // 打ち切った run は残りが未着手のまま残るので完了評価では閉じられない。
    // ここで failed に確定させ、次の送信を塞がない (未着手は再送信で継続する)
    if (abortedByCapacity.length > 0 || abortedByLimit) {
      await finalizeJukuNotificationRun(c.env.DB, claim.run.id, 'failed');
    }
    const evaluated = await evaluateNotificationRun(c.env.DB, claim.run);
    return c.json({
      success: true,
      data: {
        runId: claim.run.id,
        runStatus:
          abortedByCapacity.length > 0 || abortedByLimit
            ? 'failed'
            : (evaluated.finalized ?? 'running'),
        abortedByCapacity,
        abortedByLimit,
        outcomes,
        counts: {
          success: outcomes.filter((o) => o.result === 'success').length,
          failed: outcomes.filter((o) => o.result === 'failed').length,
          unknown: outcomes.filter((o) => o.result === 'unknown').length,
          skipped: outcomes.filter((o) => o.result === 'skipped').length,
        },
      },
    });
  } catch (err) {
    console.error('POST /api/juku/notifications/send error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/** どの hash がずれたか。UI が「何をやり直すか」を言えるように内訳で返す */
function testMismatchOf(
  test: { template_id: string | null; template_content_hash: string; variables_hash: string; targets_hash: string } | null,
  templateId: string,
  hashes: { templateContentHash: string; variablesHash: string; targetsHash: string },
): string[] | null {
  if (!test) return ['untested'];
  const mismatch: string[] = [];
  if (test.template_id !== templateId) mismatch.push('template');
  if (test.template_content_hash !== hashes.templateContentHash) mismatch.push('content');
  if (test.variables_hash !== hashes.variablesHash) mismatch.push('variables');
  if (test.targets_hash !== hashes.targetsHash) mismatch.push('targets');
  return mismatch.length > 0 ? mismatch : null;
}

// POST /api/juku/notifications/runs/:id/close — クラッシュした run の手動クローズ
juku.post('/api/juku/notifications/runs/:id/close', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const run = await getJukuNotificationRunById(c.env.DB, id);
    if (!run) return c.json({ success: false, error: 'Run not found' }, 404);

    const result = await closeJukuNotificationRun(c.env.DB, id);
    if (!result.ok) {
      if (result.reason === 'not_running') {
        return c.json(
          { success: false, error: 'この実行は既に終了しています', code: 'not_running' },
          409,
        );
      }
      return c.json(
        {
          success: false,
          error: '結果が確定していない宛先が残っています。先に成功 / 失敗を記録してください',
          code: 'unresolved_targets',
          data: {
            unresolved: result.unresolved.map((row) => ({
              notificationId: row.id,
              applicationId: row.application_id,
              result: row.result,
            })),
          },
        },
        409,
      );
    }
    return c.json({ success: true, data: { runId: id, status: 'failed' } });
  } catch (err) {
    console.error('POST /api/juku/notifications/runs/:id/close error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/notifications/:id/resolve — 結果不明 (と残留 sending) の手動解消
juku.post('/api/juku/notifications/:id/resolve', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const parsed = await readJsonBody<{ result?: unknown }>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);
    const result = parsed.body.result;
    if (result !== 'success' && result !== 'failed') {
      return c.json({ success: false, error: "result は 'success' / 'failed' で指定してください" }, 400);
    }

    const notification = await c.env.DB.prepare(
      `SELECT * FROM juku_notifications WHERE id = ?`,
    )
      .bind(id)
      .first<JukuNotificationRow>();
    if (!notification) return c.json({ success: false, error: 'Notification not found' }, 404);
    if (notification.result !== 'unknown' && notification.result !== 'sending') {
      return c.json(
        { success: false, error: 'この通知は既に結果が確定しています', code: 'already_resolved' },
        409,
      );
    }

    const application = await getJukuApplicationById(c.env.DB, notification.application_id);

    // 成功として記録するときは、claim 時のスナップショット (実際に送った宛先) と
    // 展開済み本文で messages_log を復元する。テンプレートが後から編集されても
    // 個別トーク履歴には送った本文が残る
    const canLog =
      result === 'success' &&
      Boolean(notification.sent_friend_id) &&
      Boolean(notification.rendered_content) &&
      Boolean(application);

    const { applied } = await resolveJukuNotificationManually(c.env.DB, {
      id,
      result,
      messagesLog: canLog
        ? {
            friendId: notification.sent_friend_id!,
            lineAccountId: application!.line_account_id,
            messageType: notification.rendered_message_type ?? 'text',
            content: notification.rendered_content!,
          }
        : null,
      promotionDeadline:
        result === 'success' && notification.type === 'promoted' && application
          ? { applicationId: application.id, deadline: promotionDeadlineFrom(new Date()) }
          : null,
      actorStaffId: actorOf(c).actorStaffId,
      actorName: actorOf(c).actorName,
    });

    if (!applied) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
        },
        409,
      );
    }
    return c.json({ success: true, data: { notificationId: id, result } });
  } catch (err) {
    console.error('POST /api/juku/notifications/:id/resolve error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/juku/applications/:id/alt-contact — 代替連絡の記録 (§4.1)
juku.post('/api/juku/applications/:id/alt-contact', requireRole('owner', 'admin'), async (c) => {
  try {
    const id = c.req.param('id')!;
    const parsed = await readJsonBody<{ type?: string; expectedRev?: string }>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);
    const body = parsed.body;
    if (!isNotificationType(body.type)) {
      return c.json({ success: false, error: '通知種別が不正です' }, 400);
    }
    if (typeof body.expectedRev !== 'string' || !body.expectedRev) {
      return c.json({ success: false, error: 'expectedRev は必須です' }, 400);
    }

    const application = await getJukuApplicationById(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }

    const result = await recordJukuAltContact(c.env.DB, {
      applicationId: id,
      type: body.type,
      expectedRev: body.expectedRev,
      // 繰り上げ当選は代替連絡の記録時点から 48h を起算する (spec §7.4.1 T8)
      promotionDeadline: body.type === 'promoted' ? promotionDeadlineFrom(new Date()) : null,
      actorStaffId: actorOf(c).actorStaffId,
      actorName: actorOf(c).actorName,
      // 新規記録は種別の対象状態にある応募にだけ許す。落選者に当選通知の
      // 代替連絡を記録できると、通知記録と選考状態が食い違ったまま消化済みになる
      // (既に送信失敗の記録がある応募は、その後の状態変更後でも追記できる)
      requiredStatus: NOTIFICATION_TARGET_STATUS[body.type],
    });

    const latest = (await getJukuApplicationWithAnswers(c.env.DB, id))!;
    if (!result.ok) {
      if (result.reason === 'already_recorded') {
        return c.json(
          {
            success: false,
            error:
              result.current.result === 'success'
                ? 'この通知は既に送信済みです'
                : '送信の結果が確定していません。先に成功 / 失敗を記録してください',
            code: 'already_recorded',
            data: { notificationId: result.current.id, result: result.current.result },
          },
          409,
        );
      }
      if (result.reason === 'status_mismatch') {
        return c.json(
          {
            success: false,
            error: `この応募は「${NOTIFICATION_TARGET_STATUS[body.type]}」ではないため、この種別の代替連絡を記録できません`,
            code: 'status_mismatch',
            data: { currentStatus: result.currentStatus },
          },
          400,
        );
      }
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
          data: serializeApplicationState(latest),
        },
        409,
      );
    }

    return c.json({ success: true, data: serializeApplicationState(latest) });
  } catch (err) {
    console.error('POST /api/juku/applications/:id/alt-contact error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── 受講資格 (§10 — 診断連携の CRM 側) ──────────────────────────────────────
//
// 開放可否の照会 (entitlement) は診断側からのサーバ間呼び出し。管理 API キーでは
// なく専用の共有 Bearer を 2 世代併存で受ける (無停止ローテーション — docs/51 §6)
// ため、auth ミドルウェアは GET のみ素通しにしてここで検証する。

type EntitlementStatus = 'none' | 'confirmed' | 'revoked';
type EntitlementBasis = 'result' | 'application';
type EntitlementTokenGeneration = 'current' | 'previous';

/**
 * Bearer を 2 世代と定数時間で突き合わせ、一致した世代を返す (判断 #16)。
 *
 * Workers に timingSafeEqual が無いので HMAC でダイジェスト化して
 * `crypto.subtle.verify` に比較させる。**ブラインド鍵はリクエストごとの乱数** —
 * 固定鍵だとダイジェストが決定的になり、比較そのものが照合オラクルになる。
 */
async function verifyEntitlementBearer(
  env: { ENTITLEMENT_TOKEN_CURRENT?: string; ENTITLEMENT_TOKEN_PREVIOUS?: string },
  authHeader: string | undefined,
): Promise<EntitlementTokenGeneration | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const presented = authHeader.slice('Bearer '.length).trim();
  if (!presented) return null;

  const encoder = new TextEncoder();
  const blindingKey = await crypto.subtle.importKey(
    'raw',
    crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  const presentedDigest = await crypto.subtle.sign(
    'HMAC',
    blindingKey,
    encoder.encode(presented),
  );

  // 未設定の世代は常に不一致。空文字の env と空の Bearer を一致させない
  const matches = async (expected: string | undefined): Promise<boolean> =>
    expected
      ? crypto.subtle.verify('HMAC', blindingKey, presentedDigest, encoder.encode(expected))
      : false;

  // 両世代を必ず評価する。短絡すると「current で落ちた」と「両方で落ちた」の
  // 時間差からどちらが現行かが漏れる
  const [isCurrent, isPrevious] = await Promise.all([
    matches(env.ENTITLEMENT_TOKEN_CURRENT),
    matches(env.ENTITLEMENT_TOKEN_PREVIOUS),
  ]);
  if (isCurrent) return 'current';
  if (isPrevious) return 'previous';
  return null;
}

/**
 * 判定基準の応募に対する開放可否 (§10-1 の 3・4)。
 *
 * 共通照合条件 (応募の現在の LINE アカウント == 照会の lineUserId) を先に通す。
 * 判定は confirmed の **経験**ベース — 確定後の辞退が資格喪失に当たるかは運営の
 * 裁定事項で、裁定前に完全版を自動失効させない (§10-1 の宣言)。
 */
async function decideEntitlementStatus(
  db: D1Database,
  application: JukuApplicationRow | null,
  lineUserId: string,
): Promise<{ status: EntitlementStatus; lineUserIdMatched: boolean | null }> {
  // 判定基準の応募が無ければ照合そのものが起きない。false と潰すと監査ログで
  // 「本人不一致」と「そもそも紐づけなし」が区別できなくなる
  if (!application) return { status: 'none', lineUserIdMatched: null };

  const friend = application.friend_id ? await getFriendById(db, application.friend_id) : null;
  const matched = !!friend?.line_user_id && friend.line_user_id === lineUserId;
  if (!matched) return { status: 'none', lineUserIdMatched: false };

  const reached = await reachedStatusesOf(db, application.id, application.status);
  if (!reached.includes('confirmed')) return { status: 'none', lineUserIdMatched: true };

  return {
    status: application.entitlement_revoked_at ? 'revoked' : 'confirmed',
    lineUserIdMatched: true,
  };
}

// GET /api/juku/entitlement — 開放可否の照会 (docs/50 §5-3 契約)
juku.get('/api/juku/entitlement', async (c) => {
  const noStore = { 'Cache-Control': 'no-store' };
  try {
    const generation = await verifyEntitlementBearer(c.env, c.req.header('Authorization'));
    if (!generation) {
      // 拒否も監査に残す。診断側が古いトークンのまま配備されると、ログが無ければ
      // 「完全版が開かない」問い合わせが来るまで誰も気づけない (トークン値は書かない)
      console.warn(
        JSON.stringify({
          event: 'juku.entitlement.unauthorized',
          at: jstNow(),
          hasAuthorizationHeader: !!c.req.header('Authorization'),
        }),
      );
      return c.json({ error: 'unauthorized' }, 401, noStore);
    }

    const externalId = (c.req.query('externalId') ?? '').trim();
    const jukuApplicationId = (c.req.query('jukuApplicationId') ?? '').trim();
    const lineUserId = (c.req.query('lineUserId') ?? '').trim();

    // lineUserId は両 basis 共通の照合条件。欠けたまま none を返すと診断側の
    // 呼び出し不備が「完全版が開かない」症状に化けて誰も気づけない
    if (!lineUserId) return c.json({ error: 'lineUserId is required' }, 400, noStore);
    if (!externalId && !jukuApplicationId) {
      return c.json({ error: 'externalId or jukuApplicationId is required' }, 400, noStore);
    }

    const diagnosis = externalId
      ? await getJukuDiagnosisByExternalId(c.env.DB, externalId)
      : null;

    let basis: EntitlementBasis;
    let application: JukuApplicationRow | null = null;
    if (diagnosis) {
      // 取り込み済みなら常に result 基準。archived (対象外処分済み) と紐づけなしは
      // 「判定基準の応募を持たない」= none であって、application 基準の暫定判定へは
      // 落とさない — 暫定判定は「未取り込みの場合に限り」(docs/50 §5-3)。落とすと
      // 処分済み・解除済みの結果が応募の権利で救済されてしまう
      basis = 'result';
      if (!diagnosis.archived && diagnosis.application_id) {
        application = await getJukuApplicationById(c.env.DB, diagnosis.application_id);
      }
    } else {
      basis = 'application';
      if (jukuApplicationId) {
        application = await getJukuApplicationById(c.env.DB, jukuApplicationId);
      }
    }

    const { status, lineUserIdMatched } = await decideEntitlementStatus(
      c.env.DB,
      application,
      lineUserId,
    );
    // none は応募の存在も期も明かさない (未知 ID との区別を作らない)
    const resolved = status === 'none' ? null : application;

    // アクセス監査 (§10-1・docs/50 §10)。**トークン値と lineUserId 生値は書かない**
    // — lineUserId は照合結果の bool だけを残す
    console.log(
      JSON.stringify({
        event: 'juku.entitlement',
        at: jstNow(),
        tokenGeneration: generation,
        externalId: externalId || null,
        jukuApplicationId: jukuApplicationId || null,
        resolvedApplicationId: resolved?.id ?? null,
        basis,
        status,
        lineUserIdMatched,
      }),
    );

    return c.json(
      {
        status,
        basis,
        cohort: resolved?.cohort ?? null,
        jukuApplicationId: resolved?.id ?? null,
      },
      200,
      noStore,
    );
  } catch (err) {
    console.error('GET /api/juku/entitlement error:', err);
    return c.json({ error: 'internal_error' }, 500, noStore);
  }
});

// ─── 資格喪失の裁定 (§10-2) ──────────────────────────────────────────────────

async function adjudicateEntitlementRoute(c: Context<Env>, action: 'revoke' | 'restore') {
  try {
    const id = c.req.param('id')!;
    const parsed = await readJsonBody<{ reason?: unknown; expectedRev?: unknown }>(c);
    if (!parsed.ok) return c.json(BAD_BODY, 400);

    const reason = typeof parsed.body.reason === 'string' ? parsed.body.reason.trim() : '';
    const expectedRev =
      typeof parsed.body.expectedRev === 'string' ? parsed.body.expectedRev : '';
    if (!reason) return c.json({ success: false, error: '理由は必須です' }, 400);
    if (!expectedRev) return c.json({ success: false, error: 'expectedRev は必須です' }, 400);

    const application = await getJukuApplicationById(c.env.DB, id);
    if (!application) {
      return c.json({ success: false, error: 'Application not found' }, 404);
    }

    // revoked の意味は「一度 confirmed になった後に資格を失った」(docs/50 §5-3)。
    // 経験の無い応募に立てても entitlement は none のままで、台帳にだけ裁定が残る。
    //
    // **回復側には課さない**: 判断 #17 のとおり activity_log は欠落し得る。確定 →
    // 辞退 → 剥奪まで進んだ応募のログが失われると、経験を再導出できず回復が
    // 恒久的に閉じてしまう。剥奪が済んでいること自体 (下の not_revoked) が
    // 「一度は経験があった」の十分な証跡になる
    if (action === 'revoke') {
      const reached = await reachedStatusesOf(c.env.DB, application.id, application.status);
      if (!reached.includes('confirmed')) {
        return c.json(
          {
            success: false,
            error: '受講確定の経験がない応募には資格喪失の裁定を記録できません',
            code: 'not_confirmed',
          },
          400,
        );
      }
    }

    if (action === 'revoke' && application.entitlement_revoked_at) {
      return c.json(
        { success: false, error: '既に資格喪失として裁定済みです', code: 'already_revoked' },
        409,
      );
    }
    if (action === 'restore' && !application.entitlement_revoked_at) {
      return c.json(
        { success: false, error: '資格喪失の裁定がありません', code: 'not_revoked' },
        409,
      );
    }

    const { applied } = await adjudicateJukuEntitlement(c.env.DB, {
      applicationId: id,
      expectedRev,
      action,
      reason,
      actor: actorOf(c),
    });
    if (!applied) {
      return c.json(
        {
          success: false,
          error: '他の操作と競合しました。最新の状態を確認してから再実行してください',
          code: 'conflict',
        },
        409,
      );
    }

    const latest = await getJukuApplicationById(c.env.DB, id);
    return c.json({
      success: true,
      data: {
        id,
        rev: latest?.rev ?? null,
        entitlementRevokedAt: latest?.entitlement_revoked_at ?? null,
        entitlementRevokedReason: latest?.entitlement_revoked_reason ?? null,
      },
    });
  } catch (err) {
    console.error(`POST /api/juku/applications/:id/entitlement-${action} error:`, err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
}

// 資格喪失の裁定履歴 (§12-3 の運用画面)。応募単位 / cohort 全体の両方を返す
juku.get(
  '/api/juku/applications/:id/entitlement-adjudications',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const rows = await listJukuEntitlementAdjudications(c.env.DB, {
        applicationId: c.req.param('id')!,
      });
      return c.json({
        success: true,
        data: {
          adjudications: rows.map((row) => ({
            id: row.id,
            action: row.action,
            reason: row.reason,
            actorName: row.actor_name,
            createdAt: row.created_at,
          })),
        },
      });
    } catch (err) {
      console.error('GET /api/juku/applications/:id/entitlement-adjudications error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

juku.post(
  '/api/juku/applications/:id/entitlement-revoke',
  requireRole('owner', 'admin'),
  (c) => adjudicateEntitlementRoute(c, 'revoke'),
);

juku.post(
  '/api/juku/applications/:id/entitlement-restore',
  requireRole('owner', 'admin'),
  (c) => adjudicateEntitlementRoute(c, 'restore'),
);

// ─── 診断案内ハンドオフリンクの発行 (§10-3) ──────────────────────────────────

const HANDOFF_FAILURE_MESSAGE: Record<HandoffTokenFailureCode, string> = {
  signing_kid_not_configured: '診断案内の署名鍵 (kid) が設定されていません',
  signing_secrets_not_configured: '診断案内の署名秘密が設定されていません',
  signing_secrets_invalid: '診断案内の署名秘密の形式が不正です',
  signing_secret_not_found: '設定された kid に対応する署名秘密がありません',
  liff_id_not_configured: '診断 LIFF ID が設定されていません',
};

// POST /api/juku/applications/:id/handoff-link — 結合検証用の発行 API。
// F6 (応募完了メッセージへの自動組み込み) は診断公開トラック (§10-3・§16)
juku.post(
  '/api/juku/applications/:id/handoff-link',
  requireRole('owner', 'admin'),
  async (c) => {
    try {
      const id = c.req.param('id')!;
      const application = await getJukuApplicationById(c.env.DB, id);
      if (!application) {
        return c.json({ success: false, error: 'Application not found' }, 404);
      }

      // 未紐づけ応募には送信不可 (docs/50 C3)。lineUserId クレームは応募の
      // **現在の**紐づけから採る — リクエスト入力を受けると訂正前の旧アカウントに
      // 権利が残る (docs/50 §4-4)
      const friend = application.friend_id
        ? await getFriendById(c.env.DB, application.friend_id)
        : null;
      if (!friend?.line_user_id) {
        return c.json(
          {
            success: false,
            error: 'LINE の友だちと紐づいていない応募には診断案内を発行できません',
            code: 'friend_required',
          },
          400,
        );
      }

      const issued = await issueJukuHandoffToken(c.env, {
        lineUserId: friend.line_user_id,
        jukuApplicationId: application.id,
        cohort: application.cohort,
      });
      if (!issued.ok) {
        return c.json(
          { success: false, error: HANDOFF_FAILURE_MESSAGE[issued.code], code: issued.code },
          503,
        );
      }

      // トークン値はログに出さない (§10-3)。URL は応答でだけ運営に渡す
      return c.json({
        success: true,
        data: { url: issued.url, expiresAt: issued.expiresAt, kid: issued.kid },
      });
    } catch (err) {
      console.error('POST /api/juku/applications/:id/handoff-link error:', err);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
  },
);

export { juku };
