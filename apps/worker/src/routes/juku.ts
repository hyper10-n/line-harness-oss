import { Hono, type Context } from 'hono';
import {
  addFriendSelectionFlag,
  applyJukuTransition,
  clearJukuDuplicate,
  getAccountSetting,
  getFormById,
  getFormSubmissionById,
  getJukuApplicationById,
  getJukuApplicationByFormSubmissionId,
  getJukuApplicationWithAnswers,
  getJukuFormSettings,
  getJukuFormSettingsList,
  getJukuMaxWaitlistRank,
  getLineAccountById,
  listFriendSelectionFlags,
  listJukuActivityLog,
  listJukuApplications,
  listJukuClasses,
  listJukuDiagnosisForApplication,
  listJukuNotificationsForApplication,
  listJukuOrphanSubmissions,
  patchJukuApplication,
  removeFriendSelectionFlag,
  resolveJukuConfirmationManually,
  searchJukuFriendCandidates,
  setJukuApplicationFriend,
  setJukuApplicationIntegrityError,
  toJstString,
  upsertJukuFormSettings,
  type JukuActivityLogInput,
  type JukuActorInput,
  type JukuApplicationListRow,
  type JukuApplicationWithAnswers,
  type JukuClassRow,
  type JukuFormSettingsRow,
} from '@line-crm/db';
import type { JukuApplicationStatus } from '@line-crm/shared';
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
    const { applied } = await applyJukuTransition(c.env.DB, {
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

    return c.json({ success: true, data: serializeApplicationState(latest) });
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
  notifications: Array<{ type: string; result: string; createdAt: string }>;
}

interface BoardRow {
  raw: JukuApplicationListRow;
  answers: Record<string, unknown>;
  view: BoardApplication;
  /** 第1希望のクラスコード。第1希望需要・フィルタの両方がこの値を見る */
  firstChoiceCode: string | null;
  choiceCodes: string[];
}

/** 診断ペイロードから一覧セルが要る 2 点だけを取り出す (全文は詳細でのみ返す) */
function diagnosisSummary(row: JukuApplicationListRow) {
  if (!row.diagnosis_id) return null;
  const payload = parseAnswers(row.diagnosis_payload);
  const quality = payload.answerQuality;
  const hasQualityFlag =
    typeof quality === 'object' && quality !== null
      ? Boolean((quality as Record<string, unknown>).insincere)
      : false;
  return {
    id: row.diagnosis_id,
    takenAt: row.diagnosis_taken_at,
    typeName: typeof payload.typeName === 'string' ? payload.typeName : null,
    hasQualityFlag,
    total: row.diagnosis_total ?? 0,
    linkKind: row.diagnosis_link_kind,
  };
}

function toBoardRow(row: JukuApplicationListRow): BoardRow {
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
    notifications,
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
function buildClassStats(classes: JukuClassRow[], scope: BoardRow[]): JukuClassStat[] {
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
    // 未突合プールは M4 (診断突合) で開通する。取り込み経路が無い間は常に 0
    unmatchedDiagnosisCount: 0,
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
  // 未突合プールは M4 まで空。候補ありの行は存在しないので常に 0 件になる
  if (f.diagnosis === 'unmatched') return false;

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
    // 母集団は常に期の全件。募集ラウンドは表示のフィルタであって集計の単位では
    // ない — 席は期で 1 つなので、ラウンドで絞ると他ラウンドが埋めた席が見えなく
    // なり、定員超過の検知が壊れる
    const rows = cohort
      ? (await listJukuApplications(c.env.DB, { cohort })).map(toBoardRow)
      : [];

    // サマリーとクラス統計は表示トグルに関係なく重複(旧) を除く (§0-E)
    const summaryScope = rows.filter((row) => !isDuplicateOld(row));
    const classStats = buildClassStats(classes, summaryScope);
    const summary = buildSummary(
      summaryScope,
      classStats,
      cohort ? await getJukuMaxWaitlistRank(c.env.DB, cohort) : 0,
      cohort ? (await listJukuOrphanSubmissions(c.env.DB, cohort)).length : 0,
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
      ? (await listJukuApplications(c.env.DB, { cohort })).map(toBoardRow)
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

    const [activityLog, notifications, diagnosis] = await Promise.all([
      listJukuActivityLog(c.env.DB, id),
      listJukuNotificationsForApplication(c.env.DB, id),
      listJukuDiagnosisForApplication(c.env.DB, id),
    ]);
    const flags = application.friend_id
      ? await listFriendSelectionFlags(c.env.DB, application.friend_id)
      : [];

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
        diagnosis: diagnosis.map((d) => ({
          id: d.id,
          takenAt: d.taken_at,
          payload: parseAnswers(d.payload),
          linkKind: d.link_kind,
          superseded: Boolean(d.superseded),
        })),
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
    const applied: string[] = [];
    for (let i = 0; i < loaded.length; i++) {
      const { target, application, to } = loaded[i];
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
          },
          409,
        );
      }
      applied.push(target.id);
    }

    return c.json({ success: true, data: { applied, conflicted: null, remaining: [] } });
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
    return c.json({
      success: true,
      data: serializeApplicationState(reconciled),
      warnings: reconcileFailed ? [RECONCILE_WARNING] : [],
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
    return c.json({
      success: true,
      data: serializeApplicationState(reconciled),
      warnings: reconcileFailed ? [RECONCILE_WARNING] : [],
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

juku.get('/api/juku/integrity', async (c) => {
  try {
    const url = new URL(c.req.url);
    const { cohort } = await resolveCohort(c.env.DB, url.searchParams.get('cohort'));
    if (!cohort) {
      return c.json({ success: true, data: { cohort: '', applications: [], orphans: [] } });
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
      },
    });
  } catch (err) {
    console.error('GET /api/juku/integrity error:', err);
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


export { juku };
