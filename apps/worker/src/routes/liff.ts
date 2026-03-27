import { Hono } from 'hono';
import {
  getFriendByLineUserId,
  createUser,
  getUserByEmail,
  linkFriendToUser,
  upsertFriend,
  getEntryRouteByRefCode,
  recordRefTracking,
  addTagToFriend,
  jstNow,
} from '@line-crm/db';
import type { Env } from '../index.js';

const liffRoutes = new Hono<Env>();

// ─── LINE Login OAuth (bot_prompt=aggressive) ───────────────────

/**
 * GET /auth/line — redirect to LINE Login with bot_prompt=aggressive
 *
 * This is THE friend-add URL. Put this on LPs, SNS, ads.
 * Query params:
 *   ?ref=xxx     — attribution tracking
 *   ?redirect=url — redirect after completion
 *   ?gclid=xxx   — Google Ads click ID
 *   ?fbclid=xxx  — Meta Ads click ID
 *   ?utm_source=xxx, utm_medium, utm_campaign, utm_content, utm_term — UTM params
 */
liffRoutes.get('/auth/line', (c) => {
  const ref = c.req.query('ref') || '';
  const redirect = c.req.query('redirect') || '';
  const gclid = c.req.query('gclid') || '';
  const fbclid = c.req.query('fbclid') || '';
  const utmSource = c.req.query('utm_source') || '';
  const utmMedium = c.req.query('utm_medium') || '';
  const utmCampaign = c.req.query('utm_campaign') || '';
  const utmContent = c.req.query('utm_content') || '';
  const utmTerm = c.req.query('utm_term') || '';
  const liffUrl = c.env.LIFF_URL;
  const channelId = c.env.LINE_LOGIN_CHANNEL_ID;
  const baseUrl = new URL(c.req.url).origin;
  const callbackUrl = `${baseUrl}/auth/callback`;

  // Build LIFF URL with ref + ad params (for mobile → LINE app)
  const liffParams = new URLSearchParams();
  if (ref) liffParams.set('ref', ref);
  if (redirect) liffParams.set('redirect', redirect);
  if (gclid) liffParams.set('gclid', gclid);
  if (fbclid) liffParams.set('fbclid', fbclid);
  if (utmSource) liffParams.set('utm_source', utmSource);
  if (utmMedium) liffParams.set('utm_medium', utmMedium);
  if (utmCampaign) liffParams.set('utm_campaign', utmCampaign);
  if (utmContent) liffParams.set('utm_content', utmContent);
  if (utmTerm) liffParams.set('utm_term', utmTerm);
  const liffTarget = liffParams.toString()
    ? `${liffUrl}?${liffParams.toString()}`
    : liffUrl;

  // Build OAuth URL (for desktop fallback)
  // Pack all tracking params into state so they survive the OAuth redirect
  const state = JSON.stringify({ ref, redirect, gclid, fbclid, utmSource, utmMedium, utmCampaign, utmContent, utmTerm });
  const encodedState = btoa(state);
  const loginUrl = new URL('https://access.line.me/oauth2/v2.1/authorize');
  loginUrl.searchParams.set('response_type', 'code');
  loginUrl.searchParams.set('client_id', channelId);
  loginUrl.searchParams.set('redirect_uri', callbackUrl);
  loginUrl.searchParams.set('scope', 'profile openid');
  loginUrl.searchParams.set('bot_prompt', 'aggressive');
  loginUrl.searchParams.set('state', encodedState);

  // Serve landing page that opens LINE app on mobile
  return c.html(authLandingPage(liffTarget, loginUrl.toString()));
});

/**
 * GET /auth/callback — LINE Login callback
 *
 * Exchanges code for tokens, extracts sub (UUID), links friend.
 */
liffRoutes.get('/auth/callback', async (c) => {
  const code = c.req.query('code');
  const stateParam = c.req.query('state') || '';
  const error = c.req.query('error');

  // Parse state (contains ref, redirect, and ad click IDs)
  let ref = '';
  let redirect = '';
  let gclid = '';
  let fbclid = '';
  let utmSource = '';
  let utmMedium = '';
  let utmCampaign = '';
  let utmContent = '';
  let utmTerm = '';
  try {
    const parsed = JSON.parse(atob(stateParam));
    ref = parsed.ref || '';
    redirect = parsed.redirect || '';
    gclid = parsed.gclid || '';
    fbclid = parsed.fbclid || '';
    utmSource = parsed.utmSource || '';
    utmMedium = parsed.utmMedium || '';
    utmCampaign = parsed.utmCampaign || '';
    utmContent = parsed.utmContent || '';
    utmTerm = parsed.utmTerm || '';
  } catch {
    // ignore
  }

  if (error || !code) {
    return c.html(errorPage(error || 'Authorization failed'));
  }

  try {
    const baseUrl = new URL(c.req.url).origin;
    const callbackUrl = `${baseUrl}/auth/callback`;

    // Exchange code for tokens
    const tokenRes = await fetch('https://api.line.me/oauth2/v2.1/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl,
        client_id: c.env.LINE_LOGIN_CHANNEL_ID,
        client_secret: c.env.LINE_LOGIN_CHANNEL_SECRET,
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error('Token exchange failed:', errText);
      return c.html(errorPage('Token exchange failed'));
    }

    const tokens = await tokenRes.json<{
      access_token: string;
      id_token: string;
      token_type: string;
    }>();

    // Verify ID token to get sub
    const verifyRes = await fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        id_token: tokens.id_token,
        client_id: c.env.LINE_LOGIN_CHANNEL_ID,
      }),
    });

    if (!verifyRes.ok) {
      return c.html(errorPage('ID token verification failed'));
    }

    const verified = await verifyRes.json<{
      sub: string;
      name?: string;
      email?: string;
      picture?: string;
    }>();

    // Get profile via access token
    const profileRes = await fetch('https://api.line.me/v2/profile', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });

    let displayName = verified.name || 'Unknown';
    let pictureUrl: string | null = null;
    if (profileRes.ok) {
      const profile = await profileRes.json<{
        userId: string;
        displayName: string;
        pictureUrl?: string;
      }>();
      displayName = profile.displayName;
      pictureUrl = profile.pictureUrl || null;
    }

    const db = c.env.DB;
    const lineUserId = verified.sub;

    // Upsert friend (may not exist yet if webhook hasn't fired)
    const friend = await upsertFriend(db, {
      lineUserId,
      displayName,
      pictureUrl,
      statusMessage: null,
    });

    // Create or find user → link
    let userId: string | null = null;

    // Check if already linked
    const existingUserId = friend.user_id;
    if (existingUserId) {
      userId = existingUserId;
    } else {
      // Try to find by email
      if (verified.email) {
        const existingUser = await getUserByEmail(db, verified.email);
        if (existingUser) userId = existingUser.id;
      }

      // Create new user
      if (!userId) {
        const newUser = await createUser(db, {
          email: verified.email || null,
          displayName,
        });
        userId = newUser.id;
      }

      // Link friend to user
      await linkFriendToUser(db, friend.id, userId);
    }

    // Attribution tracking
    if (ref) {
      // Save ref_code on the friend record (first touch wins — only set if not already set)
      await db
        .prepare(`UPDATE friends SET ref_code = ? WHERE id = ? AND ref_code IS NULL`)
        .bind(ref, friend.id)
        .run();

      // Look up entry route config
      const route = await getEntryRouteByRefCode(db, ref);

      // Persist tracking event
      await recordRefTracking(db, {
        refCode: ref,
        friendId: friend.id,
        entryRouteId: route?.id ?? null,
        sourceUrl: null,
      });

      if (route) {
        // Auto-tag the friend
        if (route.tag_id) {
          await addTagToFriend(db, friend.id, route.tag_id);
        }
        // Auto-enroll in scenario (scenario_id stored; enrollment handled by scenario engine)
        // Future: call enrollFriendInScenario(db, friend.id, route.scenario_id) here
      }
    }

    // Save ad click IDs + UTM to friend metadata (for future ad API postback)
    const adMeta: Record<string, string> = {};
    if (gclid) adMeta.gclid = gclid;
    if (fbclid) adMeta.fbclid = fbclid;
    if (utmSource) adMeta.utm_source = utmSource;
    if (utmMedium) adMeta.utm_medium = utmMedium;
    if (utmCampaign) adMeta.utm_campaign = utmCampaign;
    if (utmContent) adMeta.utm_content = utmContent;
    if (utmTerm) adMeta.utm_term = utmTerm;

    if (Object.keys(adMeta).length > 0) {
      const existingMeta = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friend.id)
        .first<{ metadata: string }>();
      const merged = { ...JSON.parse(existingMeta?.metadata || '{}'), ...adMeta };
      await db
        .prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(merged), jstNow(), friend.id)
        .run();
    }

    // Redirect or show completion (validate redirect target to prevent open redirect)
    if (redirect) {
      try {
        const redirectUrl = new URL(redirect);
        const allowedHosts = ['magical-pass.jp', 'www.magical-pass.jp', 'order.magical-pass.app'];
        const origin = new URL(c.req.url).hostname;
        if (allowedHosts.includes(redirectUrl.hostname) || redirectUrl.hostname === origin) {
          return c.redirect(redirect);
        }
      } catch { /* invalid URL */ }
      // Fall through to completion page if redirect is invalid or not allowed
    }

    return c.html(completionPage(displayName, pictureUrl, ref));

  } catch (err) {
    console.error('Auth callback error:', err);
    return c.html(errorPage('Internal error'));
  }
});

// ─── Existing LIFF endpoints ────────────────────────────────────

// POST /api/liff/profile - get friend by LINE userId (public, no auth)
liffRoutes.post('/api/liff/profile', async (c) => {
  try {
    const body = await c.req.json<{ lineUserId: string }>();
    if (!body.lineUserId) {
      return c.json({ success: false, error: 'lineUserId is required' }, 400);
    }

    const friend = await getFriendByLineUserId(c.env.DB, body.lineUserId);
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    return c.json({
      success: true,
      data: {
        id: friend.id,
        displayName: friend.display_name,
        isFollowing: Boolean(friend.is_following),
        userId: friend.user_id,
      },
    });
  } catch (err) {
    console.error('POST /api/liff/profile error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/liff/link - link friend to user UUID (public, verified via LINE ID token)
liffRoutes.post('/api/liff/link', async (c) => {
  try {
    const body = await c.req.json<{
      idToken: string;
      displayName?: string | null;
    }>();

    if (!body.idToken) {
      return c.json({ success: false, error: 'idToken is required' }, 400);
    }

    const verifyRes = await fetch('https://api.line.me/oauth2/v2.1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        id_token: body.idToken,
        client_id: c.env.LINE_LOGIN_CHANNEL_ID,
      }),
    });

    if (!verifyRes.ok) {
      return c.json({ success: false, error: 'Invalid ID token' }, 401);
    }

    const verified = await verifyRes.json<{ sub: string; email?: string; name?: string }>();
    const lineUserId = verified.sub;
    const email = verified.email || null;

    const db = c.env.DB;
    const friend = await getFriendByLineUserId(db, lineUserId);
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    if (friend.user_id) {
      return c.json({
        success: true,
        data: { userId: friend.user_id, alreadyLinked: true },
      });
    }

    let userId: string | null = null;
    if (email) {
      const existingUser = await getUserByEmail(db, email);
      if (existingUser) userId = existingUser.id;
    }

    if (!userId) {
      const newUser = await createUser(db, {
        email,
        displayName: body.displayName || verified.name,
      });
      userId = newUser.id;
    }

    await linkFriendToUser(db, friend.id, userId);

    return c.json({
      success: true,
      data: { userId, alreadyLinked: false },
    });
  } catch (err) {
    console.error('POST /api/liff/link error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/liff/link-with-tracking - link + attribution tracking (mobile funnel)
liffRoutes.post('/api/liff/link-with-tracking', async (c) => {
  try {
    const body = await c.req.json<{
      idToken?: string | null;
      lineUserId?: string | null;
      displayName?: string | null;
      isFriend?: boolean;
      ref?: string | null;
      gclid?: string | null;
      fbclid?: string | null;
      utmSource?: string | null;
      utmMedium?: string | null;
      utmCampaign?: string | null;
      utmContent?: string | null;
      utmTerm?: string | null;
    }>();

    // Resolve lineUserId: prefer ID token verification, fall back to direct lineUserId
    let lineUserId: string | null = null;
    let email: string | null = null;

    if (body.idToken) {
      const verifyRes = await fetch('https://api.line.me/oauth2/v2.1/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          id_token: body.idToken,
          client_id: c.env.LINE_LOGIN_CHANNEL_ID,
        }),
      });
      if (verifyRes.ok) {
        const verified = await verifyRes.json<{ sub: string; email?: string; name?: string }>();
        lineUserId = verified.sub;
        email = verified.email || null;
      }
    }

    // Fallback: use lineUserId directly (from liff.getProfile().userId)
    if (!lineUserId && body.lineUserId) {
      lineUserId = body.lineUserId;
    }

    if (!lineUserId) {
      return c.json({ success: false, error: 'idToken or lineUserId is required' }, 400);
    }

    const db = c.env.DB;

    // Find or create friend (is_following=0 for provisional records)
    let friend = await getFriendByLineUserId(db, lineUserId);
    let isNewFriend = false;
    if (!friend) {
      const id = crypto.randomUUID();
      const now = jstNow();
      await db
        .prepare(
          `INSERT OR IGNORE INTO friends (id, line_user_id, display_name, is_following, metadata, created_at, updated_at)
           VALUES (?, ?, ?, 0, '{}', ?, ?)`,
        )
        .bind(id, lineUserId, body.displayName || null, now, now)
        .run();
      // Re-fetch: if INSERT was ignored (concurrent webhook created the row), we get the existing record
      friend = (await getFriendByLineUserId(db, lineUserId))!;
      isNewFriend = true;
    }

    // Sync is_following from LIFF's getFriendship() result
    if (body.isFriend && !friend.is_following) {
      await db
        .prepare('UPDATE friends SET is_following = 1, updated_at = ? WHERE id = ?')
        .bind(jstNow(), friend.id)
        .run();
      friend = { ...friend, is_following: 1 };
    }

    // Attribution tracking (same logic as /auth/callback)
    const ref = body.ref || '';
    if (ref) {
      // First-touch ref_code
      await db
        .prepare('UPDATE friends SET ref_code = ? WHERE id = ? AND ref_code IS NULL')
        .bind(ref, friend.id)
        .run();

      const route = await getEntryRouteByRefCode(db, ref);

      await recordRefTracking(db, {
        refCode: ref,
        friendId: friend.id,
        entryRouteId: route?.id ?? null,
        sourceUrl: null,
      });

      if (route?.tag_id) {
        await addTagToFriend(db, friend.id, route.tag_id);
      }
    }

    // Save ad metadata
    const adMeta: Record<string, string> = {};
    if (body.gclid) adMeta.gclid = body.gclid;
    if (body.fbclid) adMeta.fbclid = body.fbclid;
    if (body.utmSource) adMeta.utm_source = body.utmSource;
    if (body.utmMedium) adMeta.utm_medium = body.utmMedium;
    if (body.utmCampaign) adMeta.utm_campaign = body.utmCampaign;
    if (body.utmContent) adMeta.utm_content = body.utmContent;
    if (body.utmTerm) adMeta.utm_term = body.utmTerm;

    if (Object.keys(adMeta).length > 0) {
      const existingMeta = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friend.id)
        .first<{ metadata: string }>();
      const merged = { ...JSON.parse(existingMeta?.metadata || '{}'), ...adMeta };
      await db
        .prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
        .bind(JSON.stringify(merged), jstNow(), friend.id)
        .run();
    }

    // User linking (same as /api/liff/link)
    let linkedUserId = friend.user_id;
    if (!linkedUserId) {
      let userId: string | null = null;
      if (email) {
        const existingUser = await getUserByEmail(db, email);
        if (existingUser) userId = existingUser.id;
      }
      if (!userId) {
        const newUser = await createUser(db, {
          email,
          displayName: body.displayName,
        });
        userId = newUser.id;
      }
      await linkFriendToUser(db, friend.id, userId);
      linkedUserId = userId;
    }

    return c.json({
      success: true,
      data: { userId: linkedUserId, isNewFriend },
    });
  } catch (err) {
    console.error('POST /api/liff/link-with-tracking error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── Attribution Analytics ──────────────────────────────────────

/**
 * GET /api/analytics/ref-summary — ref code analytics summary
 */
liffRoutes.get('/api/analytics/ref-summary', async (c) => {
  try {
    const db = c.env.DB;

    const rows = await db
      .prepare(
        `SELECT
          er.ref_code,
          er.name,
          COUNT(DISTINCT rt.friend_id) as friend_count,
          COUNT(rt.id) as click_count,
          MAX(rt.created_at) as latest_at
        FROM entry_routes er
        LEFT JOIN ref_tracking rt ON er.ref_code = rt.ref_code
        GROUP BY er.ref_code, er.name
        ORDER BY friend_count DESC`,
      )
      .all<{
        ref_code: string;
        name: string;
        friend_count: number;
        click_count: number;
        latest_at: string | null;
      }>();

    const totalFriendsRes = await db
      .prepare(`SELECT COUNT(*) as count FROM friends WHERE is_following = 1`)
      .first<{ count: number }>();

    const friendsWithRefRes = await db
      .prepare(`SELECT COUNT(*) as count FROM friends WHERE ref_code IS NOT NULL AND ref_code != '' AND is_following = 1`)
      .first<{ count: number }>();

    const totalFriends = totalFriendsRes?.count ?? 0;
    const friendsWithRef = friendsWithRefRes?.count ?? 0;

    return c.json({
      success: true,
      data: {
        routes: (rows.results ?? []).map((r) => ({
          refCode: r.ref_code,
          name: r.name,
          friendCount: r.friend_count,
          clickCount: r.click_count,
          latestAt: r.latest_at,
        })),
        totalFriends,
        friendsWithRef,
        friendsWithoutRef: totalFriends - friendsWithRef,
        friendsWithoutRefLabel: 'LINE広告（CPF）',
      },
    });
  } catch (err) {
    console.error('GET /api/analytics/ref-summary error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/analytics/ref/:refCode — detailed friend list for a single ref code
 */
liffRoutes.get('/api/analytics/ref/:refCode', async (c) => {
  try {
    const db = c.env.DB;
    const refCode = c.req.param('refCode');

    const routeRow = await db
      .prepare(`SELECT ref_code, name FROM entry_routes WHERE ref_code = ?`)
      .bind(refCode)
      .first<{ ref_code: string; name: string }>();

    if (!routeRow) {
      return c.json({ success: false, error: 'Entry route not found' }, 404);
    }

    const friends = await db
      .prepare(
        `SELECT
          f.id,
          f.display_name,
          f.ref_code,
          rt.created_at as tracked_at
        FROM friends f
        LEFT JOIN ref_tracking rt ON f.id = rt.friend_id AND rt.ref_code = ?
        WHERE f.ref_code = ? AND f.is_following = 1
        ORDER BY rt.created_at DESC`,
      )
      .bind(refCode, refCode)
      .all<{
        id: string;
        display_name: string;
        ref_code: string | null;
        tracked_at: string | null;
      }>();

    return c.json({
      success: true,
      data: {
        refCode: routeRow.ref_code,
        name: routeRow.name,
        friends: (friends.results ?? []).map((f) => ({
          id: f.id,
          displayName: f.display_name,
          trackedAt: f.tracked_at,
        })),
      },
    });
  } catch (err) {
    console.error('GET /api/analytics/ref/:refCode error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/analytics/funnel — funnel report by ref_code
 *
 * Query params:
 *   ?from=YYYY-MM-DD  — cohort start (inclusive, JST)
 *   ?to=YYYY-MM-DD    — cohort end (exclusive next day, JST)
 */
liffRoutes.get('/api/analytics/funnel', async (c) => {
  try {
    const db = c.env.DB;
    const from = c.req.query('from');
    const to = c.req.query('to');

    // Convert date strings to JST boundaries
    const fromJst = from ? `${from}T00:00:00.000+09:00` : null;
    // to is exclusive: "2026-03-31" means < 2026-04-01
    let toJst: string | null = null;
    if (to) {
      const toDate = new Date(`${to}T00:00:00+09:00`);
      toDate.setDate(toDate.getDate() + 1);
      const y = toDate.getFullYear();
      const m = String(toDate.getMonth() + 1).padStart(2, '0');
      const d = String(toDate.getDate()).padStart(2, '0');
      toJst = `${y}-${m}-${d}T00:00:00.000+09:00`;
    }

    const dateFilter = fromJst && toJst
      ? 'AND ft.first_tracked_at >= ? AND ft.first_tracked_at < ?'
      : '';
    const dateBindings = fromJst && toJst ? [fromJst, toJst] : [];

    // Date filter for ref_code NULL cohort (uses friends.created_at directly)
    const nullDateFilter = fromJst && toJst
      ? 'AND f.created_at >= ? AND f.created_at < ?'
      : '';

    const sql = `
      WITH first_touch AS (
        SELECT rt.friend_id, MIN(rt.created_at) AS first_tracked_at
        FROM ref_tracking rt
        GROUP BY rt.friend_id
      ),
      cohort AS (
        SELECT f.id AS friend_id, f.ref_code, f.is_following
        FROM friends f
        INNER JOIN first_touch ft ON ft.friend_id = f.id
        WHERE 1=1 ${dateFilter}
      ),
      -- ref_code NULL = LINE広告（CPF）経由と推定される友だち
      null_ref_cohort AS (
        SELECT f.id AS friend_id, f.is_following
        FROM friends f
        WHERE (f.ref_code IS NULL OR f.ref_code = '')
        ${nullDateFilter}
      )
      SELECT
        er.ref_code,
        er.name,
        COUNT(DISTINCT CASE WHEN c.is_following = 1 THEN c.friend_id END) as friend_adds,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'lp_visit' THEN ce.friend_id END) as lp_visits,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'trial_signup' THEN ce.friend_id END) as trial_signups,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'contract' THEN ce.friend_id END) as contracts
      FROM entry_routes er
      LEFT JOIN cohort c ON c.ref_code = er.ref_code
      LEFT JOIN conversion_events ce ON ce.friend_id = c.friend_id
      LEFT JOIN conversion_points cp ON ce.conversion_point_id = cp.id
      WHERE er.is_active = 1 OR er.ref_code IN (SELECT DISTINCT ref_code FROM friends WHERE ref_code IS NOT NULL)
      GROUP BY er.ref_code, er.name

      UNION ALL

      SELECT
        NULL as ref_code,
        'LINE広告（CPF）' as name,
        COUNT(DISTINCT CASE WHEN nc.is_following = 1 THEN nc.friend_id END) as friend_adds,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'lp_visit' THEN ce.friend_id END) as lp_visits,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'trial_signup' THEN ce.friend_id END) as trial_signups,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'contract' THEN ce.friend_id END) as contracts
      FROM null_ref_cohort nc
      LEFT JOIN conversion_events ce ON ce.friend_id = nc.friend_id
      LEFT JOIN conversion_points cp ON ce.conversion_point_id = cp.id
    `;

    const stmt = db.prepare(sql);
    // dateBindings are used twice: once for cohort CTE, once for null_ref_cohort CTE
    const allBindings = dateBindings.length > 0 ? [...dateBindings, ...dateBindings] : [];
    const bound = allBindings.length > 0 ? stmt.bind(...allBindings) : stmt;
    const rows = await bound.all<{
      ref_code: string | null;
      name: string;
      friend_adds: number;
      lp_visits: number;
      trial_signups: number;
      contracts: number;
    }>();

    return c.json({
      success: true,
      data: {
        from: from || null,
        to: to || null,
        funnel: (rows.results ?? []).map((r) => {
          const fa = r.friend_adds;
          return {
            refCode: r.ref_code,
            name: r.name,
            friendAdds: fa,
            lpVisits: r.lp_visits,
            trialSignups: r.trial_signups,
            contracts: r.contracts,
            lpVisitRate: fa > 0 ? Math.round((r.lp_visits / fa) * 1000) / 1000 : 0,
            trialRate: fa > 0 ? Math.round((r.trial_signups / fa) * 1000) / 1000 : 0,
            contractRate: fa > 0 ? Math.round((r.contracts / fa) * 1000) / 1000 : 0,
          };
        }),
      },
    });
  } catch (err) {
    console.error('GET /api/analytics/funnel error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

/**
 * GET /api/analytics/funnel/:refCode/creatives — breakdown by utm_content within a ref_code
 */
liffRoutes.get('/api/analytics/funnel/:refCode/creatives', async (c) => {
  try {
    const db = c.env.DB;
    const refCode = c.req.param('refCode');
    const from = c.req.query('from');
    const to = c.req.query('to');

    const fromJst = from ? `${from}T00:00:00.000+09:00` : null;
    let toJst: string | null = null;
    if (to) {
      const toDate = new Date(`${to}T00:00:00+09:00`);
      toDate.setDate(toDate.getDate() + 1);
      const y = toDate.getFullYear();
      const m = String(toDate.getMonth() + 1).padStart(2, '0');
      const d = String(toDate.getDate()).padStart(2, '0');
      toJst = `${y}-${m}-${d}T00:00:00.000+09:00`;
    }

    const dateFilter = fromJst && toJst
      ? 'AND ft.first_tracked_at >= ? AND ft.first_tracked_at < ?'
      : '';

    const sql = `
      WITH first_touch AS (
        SELECT rt.friend_id, MIN(rt.created_at) AS first_tracked_at
        FROM ref_tracking rt
        GROUP BY rt.friend_id
      ),
      cohort AS (
        SELECT f.id AS friend_id, f.is_following, json_extract(f.metadata, '$.utm_content') AS creative
        FROM friends f
        INNER JOIN first_touch ft ON ft.friend_id = f.id
        WHERE f.ref_code = ? ${dateFilter}
      )
      SELECT
        COALESCE(c.creative, '(不明)') AS creative,
        COUNT(DISTINCT CASE WHEN c.is_following = 1 THEN c.friend_id END) as friend_adds,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'lp_visit' THEN ce.friend_id END) as lp_visits,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'trial_signup' THEN ce.friend_id END) as trial_signups,
        COUNT(DISTINCT CASE WHEN cp.event_type = 'contract' THEN ce.friend_id END) as contracts
      FROM cohort c
      LEFT JOIN conversion_events ce ON ce.friend_id = c.friend_id
      LEFT JOIN conversion_points cp ON ce.conversion_point_id = cp.id
      GROUP BY c.creative
      ORDER BY friend_adds DESC
    `;

    const bindings = fromJst && toJst ? [refCode, fromJst, toJst] : [refCode];
    const rows = await db.prepare(sql).bind(...bindings).all<{
      creative: string;
      friend_adds: number;
      lp_visits: number;
      trial_signups: number;
      contracts: number;
    }>();

    return c.json({
      success: true,
      data: {
        refCode,
        creatives: (rows.results ?? []).map((r) => {
          const fa = r.friend_adds;
          return {
            creative: r.creative,
            friendAdds: fa,
            lpVisits: r.lp_visits,
            trialSignups: r.trial_signups,
            contracts: r.contracts,
            lpVisitRate: fa > 0 ? Math.round((r.lp_visits / fa) * 1000) / 1000 : 0,
            trialRate: fa > 0 ? Math.round((r.trial_signups / fa) * 1000) / 1000 : 0,
            contractRate: fa > 0 ? Math.round((r.contracts / fa) * 1000) / 1000 : 0,
          };
        }),
      },
    });
  } catch (err) {
    console.error('GET /api/analytics/funnel/:refCode/creatives error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/links/wrap - wrap a URL with LIFF redirect proxy
liffRoutes.post('/api/links/wrap', async (c) => {
  try {
    const body = await c.req.json<{ url: string; ref?: string }>();
    if (!body.url) {
      return c.json({ success: false, error: 'url is required' }, 400);
    }

    const liffUrl = c.env.LIFF_URL;
    if (!liffUrl) {
      return c.json({ success: false, error: 'LIFF_URL not configured' }, 500);
    }

    const params = new URLSearchParams({ redirect: body.url });
    if (body.ref) {
      params.set('ref', body.ref);
    }

    const wrappedUrl = `${liffUrl}?${params.toString()}`;
    return c.json({ success: true, data: { url: wrappedUrl } });
  } catch (err) {
    console.error('POST /api/links/wrap error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// ─── HTML Templates ─────────────────────────────────────────────

function authLandingPage(liffUrl: string, oauthUrl: string): string {
  // Extract LIFF ID from URL like https://liff.line.me/YOUR_LIFF_ID?ref=test
  const liffIdMatch = liffUrl.match(/liff\.line\.me\/([^?]+)/);
  const liffId = liffIdMatch ? liffIdMatch[1] : '';
  // Query string part (e.g., ?ref=test)
  const qsIndex = liffUrl.indexOf('?');
  const liffQs = qsIndex >= 0 ? liffUrl.slice(qsIndex) : '';

  // line:// scheme to force open LINE app with LIFF
  const lineSchemeUrl = `https://line.me/R/app/${liffId}${liffQs}`;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LINE で開く</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Hiragino Sans', system-ui, sans-serif; background: #06C755; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { background: #fff; border-radius: 16px; padding: 40px 24px; box-shadow: 0 4px 16px rgba(0,0,0,0.15); text-align: center; max-width: 400px; width: 90%; }
    .line-icon { font-size: 48px; margin-bottom: 16px; }
    h2 { font-size: 20px; color: #333; margin-bottom: 8px; }
    .sub { font-size: 14px; color: #999; margin-bottom: 24px; }
    .btn { display: block; width: 100%; padding: 16px; border: none; border-radius: 8px; font-size: 16px; font-weight: 700; text-decoration: none; text-align: center; cursor: pointer; transition: opacity 0.15s; font-family: inherit; }
    .btn:active { opacity: 0.85; }
    .btn-line { background: #06C755; color: #fff; margin-bottom: 12px; }
    .btn-web { background: #f5f5f5; color: #666; font-size: 13px; padding: 12px; }
    .loading { margin-top: 16px; font-size: 13px; color: #999; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card" id="card">
    <div class="line-icon">💬</div>
    <h2>LINEで開く</h2>
    <p class="sub">LINEアプリが起動します</p>
    <a href="${escapeHtml(lineSchemeUrl)}" class="btn btn-line" id="openBtn">LINEアプリで開く</a>
    <a href="${escapeHtml(oauthUrl)}" class="btn btn-web" id="pcBtn">PCの方・LINEが開かない方</a>
    <p class="loading hidden" id="loading">LINEアプリを起動中...</p>
  </div>
  <script>
    var lineUrl = '${escapeHtml(lineSchemeUrl)}';
    var ua = navigator.userAgent.toLowerCase();
    var isMobile = /iphone|ipad|android/.test(ua);
    var isLine = /line\\//.test(ua);
    var isIOS = /iphone|ipad/.test(ua);
    var isAndroid = /android/.test(ua);

    if (isLine) {
      // Already in LINE — go to LIFF directly
      window.location.href = '${escapeHtml(liffUrl)}';
    } else if (isMobile) {
      // Mobile browser — try to open LINE app
      document.getElementById('loading').classList.remove('hidden');
      document.getElementById('openBtn').classList.add('hidden');

      // Use line.me/R/app/ which is a Universal Link (iOS) / App Link (Android)
      // This opens LINE app directly without showing browser login
      setTimeout(function() {
        window.location.href = lineUrl;
      }, 100);

      // Fallback: if LINE app doesn't open within 2s, show the button
      setTimeout(function() {
        document.getElementById('loading').classList.add('hidden');
        document.getElementById('openBtn').classList.remove('hidden');
        document.getElementById('openBtn').textContent = 'もう一度試す';
      }, 2500);
    }
  </script>
</body>
</html>`;
}

function completionPage(displayName: string, pictureUrl: string | null, ref: string): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>登録完了</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Hiragino Sans', system-ui, sans-serif; background: #f5f5f5; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { background: #fff; border-radius: 16px; padding: 40px 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); text-align: center; max-width: 400px; width: 90%; }
    .check { width: 64px; height: 64px; border-radius: 50%; background: #06C755; color: #fff; font-size: 32px; line-height: 64px; margin: 0 auto 16px; }
    h2 { font-size: 20px; color: #06C755; margin-bottom: 16px; }
    .profile { display: flex; align-items: center; justify-content: center; gap: 12px; margin: 16px 0; }
    .profile img { width: 48px; height: 48px; border-radius: 50%; }
    .profile .name { font-size: 16px; font-weight: 600; }
    .message { font-size: 14px; color: #666; line-height: 1.6; margin-top: 12px; }
    .ref { display: inline-block; margin-top: 12px; padding: 4px 12px; background: #f0f0f0; border-radius: 12px; font-size: 11px; color: #999; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✓</div>
    <h2>登録完了！</h2>
    <div class="profile">
      ${pictureUrl ? `<img src="${pictureUrl}" alt="">` : ''}
      <p class="name">${escapeHtml(displayName)} さん</p>
    </div>
    <p class="message">ありがとうございます！<br>これからお役立ち情報をお届けします。<br>このページは閉じて大丈夫です。</p>
    ${ref ? `<p class="ref">${escapeHtml(ref)}</p>` : ''}
  </div>
</body>
</html>`;
}

function errorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>エラー</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: 'Hiragino Sans', system-ui, sans-serif; background: #f5f5f5; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { background: #fff; border-radius: 16px; padding: 40px 24px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); text-align: center; max-width: 400px; width: 90%; }
    h2 { font-size: 18px; color: #e53e3e; margin-bottom: 12px; }
    p { font-size: 14px; color: #666; }
  </style>
</head>
<body>
  <div class="card">
    <h2>エラー</h2>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export { liffRoutes };
